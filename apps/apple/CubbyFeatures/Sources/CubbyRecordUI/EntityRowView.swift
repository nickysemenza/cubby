import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Specialist rows use the same manifest renderer and lazy explanation as ordinary entity rows.
package struct EntityQualityFact: View {
    let key: EntityKey
    let raw: JSONValue

    package init(key: EntityKey, raw: JSONValue) {
        self.key = key
        self.raw = raw
    }

    package var body: some View {
        if EntityCatalog[key].field("dataQuality") != nil,
            EntityRowPresentation.needsData(in: raw)
        {
            HStack(spacing: CubbyTokens.Space.xs) {
                Circle().fill(CubbyTokens.warning).frame(width: 6, height: 6)
                Text("Needs data")
            }
            .font(.caption.weight(.medium))
            .accessibilityLabel("Needs data")
        }
    }
}

/// The manifest-driven record row every Swift list shares (Browse, Today meals, relations,
/// pickers, journals). Line 1 is the title; line 2 leads with the status word and glyph only
/// when the record is not in its declared quiet state, then at most two facts. Declared
/// `list.rail` columns sit at the trailing edge at fixed widths; an entity without a rail keeps
/// one free trailing value over its date. Everything is read off `row.raw` — never an extra
/// request — and one spoken label covers the whole row.
///
/// A related record on a detail page picks a `role`: `.related` words every column its section
/// agreed on, and `.tableName` is the name cell of a table whose other cells hold them.
///
/// A chooser row adds `accessory` (what tapping does, or the current choice) and may add `note`
/// (why the record is offered). The accessory takes the trailing edge, so rail values move onto
/// line 2 there.
package struct EntityRowView: View {
    package enum Accessory: Hashable {
        case action(String)
        case choice(isSelected: Bool)
    }

    /// How much of its record a row has to show, by what else its host draws.
    package enum Role: Hashable {
        /// The status and at most two facts on one line.
        case list
        /// A related record without room for a table: every column its section agreed on, the most
        /// useful first, wrapping rather than leaving any out.
        case related
        /// The name cell of a table whose other cells hold `columns`.
        case tableName
    }

    /// Why a record is offered, on its own line under the facts.
    package struct Note: Hashable {
        package let text: String
        package var isSuggestion = false

        package init(_ text: String, isSuggestion: Bool = false) {
            self.text = text
            self.isSuggestion = isSuggestion
        }
    }

    package let key: EntityKey
    package let row: EntityRow
    package var columns: [String]? = nil
    package var photoMode = false
    /// Facts supplied by the containing section need no second copy in the row.
    package var contextFields: Set<String> = []
    package var showsFallbackImage = true
    package var showsLeadingImage = true
    /// Layer the entity-type corner badge over custom record imagery in mixed-entity lists.
    package var entityBadge = false
    /// Replaces the record's own title, for a surface that words an unnamed record.
    package var title: String? = nil
    package var note: Note? = nil
    package var accessory: Accessory? = nil
    package var role = Role.list
    private let mobile: NativeListPresentation.Mobile?
    @Environment(AppModel.self) private var appModel: AppModel?

    package init(
        key: EntityKey,
        row: EntityRow,
        columns: [String]? = nil,
        photoMode: Bool = false,
        contextFields: Set<String> = [],
        showsFallbackImage: Bool = true,
        showsLeadingImage: Bool = true,
        entityBadge: Bool = false,
        title: String? = nil,
        note: Note? = nil,
        accessory: Accessory? = nil,
        role: Role = .list,
        mobile: NativeListPresentation.Mobile? = nil
    ) {
        self.key = key
        self.row = row
        self.columns = columns
        self.photoMode = photoMode
        self.contextFields = contextFields
        self.showsFallbackImage = showsFallbackImage
        self.showsLeadingImage = showsLeadingImage
        self.entityBadge = entityBadge
        self.title = title
        self.note = note
        self.accessory = accessory
        self.role = role
        self.mobile = mobile
    }

    /// One manifest projection feeds both visible lines and the complete spoken row label.
    package struct Layout {
        let presentation: EntityRowPresentation
        let title: String
        let status: EntityRowPresentation.Status?
        let facts: [EntityRowPresentation.Fact]
        let subtitleText: String?
        let rail: [RecordRailCell]
        /// Free trailing value and date, for an entity that declares no rail.
        let trailingValue: EntityRowPresentation.Fact?
        let date: EntityRowPresentation.Fact?
        let needsData: Bool
        /// The declared `presentation.state` and `progress`, drawn on their own line.
        let state: RecordState?
        let progress: ProgressValue?
        /// Only facts that actually carry inherited or default provenance, avoiding empty supplement rows.
        let provenanceFields: [FieldDescriptor]
    }

    package var layout: Layout {
        let descriptor = EntityCatalog[key]
        let agreed = Set(
            (columns ?? []).compactMap { id in
                descriptor.fields.first { $0.key == id || $0.columnId == id }?.key
            })
        // The table's other cells already hold its columns.
        let contextFields = role == .tableName ? self.contextFields.union(agreed) : self.contextFields
        let mobile = role == .list ? self.mobile : nil
        let mobileColumns = mobile.map { $0.subtitle + $0.meta + $0.trailing }
        let presentation = EntityRowPresentation.resolve(
            descriptor: descriptor, row: row, columns: role == .tableName ? [] : (mobileColumns ?? columns),
            photoMode: photoMode)
        func candidates(_ ids: [String]) -> [EntityRowPresentation.Fact] {
            ids.compactMap { EntityRowPresentation.fact($0, descriptor: descriptor, row: row) }
                .filter {
                    !contextFields.contains($0.id)
                        && $0.flag != false && EntityRowPresentation.isVisibleListFactValue($0.value)
                }
        }
        let preferredTrailing = mobile.flatMap { candidates($0.trailing).first }
        let statusKey = EntityRowPresentation.statusField(descriptor: descriptor)?.key
        let status =
            statusKey.map(contextFields.contains) == true
            ? nil : EntityRowPresentation.status(descriptor: descriptor, row: row)
        // Two money figures in one row are told apart only by their names.
        let namesMoney =
            role == .related
            && descriptor.fields.count {
                agreed.contains($0.key) && !contextFields.contains($0.key) && $0.isMoney
            }
                > 1
        let declaredRail: [RecordRailCell] =
            switch role {
            case .list:
                EntityRowPresentation.rail(descriptor: descriptor, row: row)
                    .filter { !contextFields.contains($0.id) }
            case .related:
                EntityRowPresentation.rail(descriptor: descriptor, row: row)
                    .filter { agreed.contains($0.id) && !contextFields.contains($0.id) }
                    .map { namesMoney ? $0.named : $0 }
            case .tableName: []
            }
        let rail = declaredRail.filter(\.hasContent)
        // A related row's rail holds only what it draws, so every other agreed column stays a fact.
        let railKeys = Set(
            (descriptor.presentation.listRail ?? []).prefix(2).flatMap { column -> [String] in
                guard role != .list || mobile != nil else {
                    return [column.field] + [column.sub].compactMap { $0 }
                }
                guard rail.contains(where: { $0.id == column.field }) else { return [] }
                return [column.field] + (namesMoney ? [] : [column.sub].compactMap { $0 })
            })

        // The status field reads as line 2's mark (or stays quiet) and rail fields read in their
        // columns; neither repeats as the subtitle.
        let headerKeys = descriptor.presentation.recordState == nil ? [] : descriptor.headerFieldKeys
        // Off a list every agreed column shows, so only the fields the pill and meter draw stand aside.
        let stateKeys =
            role == .list
            ? headerKeys.subtracting(descriptor.presentation.detailLines.map(\.field))
            : Set(
                [
                    descriptor.presentation.recordState?.field,
                    descriptor.presentation.recordProgress?.field,
                ].compactMap { $0 })
        let lineExcluded = railKeys.union([statusKey].compactMap { $0 }).union(contextFields)
            .union(stateKeys)
        let titleSubtitle =
            mobile == nil
            ? EntityRowPresentation.titleSubtitle(descriptor: descriptor, row: row)
                .flatMap { lineExcluded.contains($0.id) ? nil : $0 }
            : nil
        let subtitleCandidates =
            mobile.map { candidates($0.subtitle).filter { !lineExcluded.contains($0.id) } }
            ?? EntityRowPresentation.subtitleFacts(descriptor: descriptor, row: row, excluding: lineExcluded)
        // Off a list, a subtitle field is either an agreed column, and so a fact, or left out.

        // Line 2 never repeats the title (an Expense named after its Product).
        func addsToTitle(_ fact: EntityRowPresentation.Fact) -> Bool {
            fact.flag != false && fact.id != descriptor.titleField
                && EntityRowPresentation.isVisibleListFactValue(fact.value)
                && fact.value.caseInsensitiveCompare(row.title) != .orderedSame
        }
        // A two-line row with a declared state reads its subtitle fields together (Why · Outcome).
        let secondary =
            role == .list && descriptor.presentation.titleSubtitle
                && descriptor.presentation.recordState != nil
            ? Array(subtitleCandidates.filter(addsToTitle).prefix(2)) : []
        let subtitle =
            titleSubtitle.flatMap { addsToTitle($0) ? $0 : nil }
            ?? (role == .list ? subtitleCandidates.first(where: addsToTitle) : nil)
        // An empty subtitle lets a composed title move its reference suffix to line 2.
        let titleParts = EntityRowPresentation.titleParts(
            descriptor: descriptor, row: row, subtitle: subtitle?.value ?? "")
        let subtitleText =
            secondary.isEmpty
            ? subtitle.map(EntityRowPresentation.lineText) ?? titleParts.subtitle
            : secondary.map(EntityRowPresentation.lineText).joined(separator: " · ")

        // Without a declared rail, the highest-priority trailing fact and a semantic date keep
        // the free trailing slot. The status field already reads on line 2.
        var trailingValue: EntityRowPresentation.Fact?
        var date: EntityRowPresentation.Fact?
        if declaredRail.isEmpty, let mobile {
            trailingValue = preferredTrailing.map {
                EntityRowPresentation.aligned($0, descriptor: descriptor, row: row)
            }
            date = candidates(mobile.meta).first { $0.isDate && $0.id != subtitle?.id }
        } else if declaredRail.isEmpty, role != .tableName {
            date = presentation.facts.first {
                $0.isDate && $0.id != "dataQuality" && !contextFields.contains($0.id)
            }
            trailingValue =
                namesMoney
                ? nil
                : presentation.facts.filter {
                    !$0.isDate && $0.id != "dataQuality" && $0.id != statusKey
                        && !contextFields.contains($0.id)
                        && descriptor.field($0.id)?.mobileSlot == "trailing"
                }.min { left, right in
                    (descriptor.field(left.id)?.mobilePriority ?? .max)
                        < (descriptor.field(right.id)?.mobilePriority ?? .max)
                }.map { EntityRowPresentation.aligned($0, descriptor: descriptor, row: row) }
        }
        let omitted = Set(
            ["dataQuality", statusKey, subtitle?.id, trailingValue?.id, date?.id].compactMap { $0 }
        ).union(railKeys).union(contextFields).union(stateKeys).union(secondary.map(\.id))
        let mobileFacts = mobile.map { candidates($0.meta) }
        let facts = (mobileFacts ?? presentation.facts).filter { !omitted.contains($0.id) && addsToTitle($0) }
        let provenanceFields = presentation.facts.compactMap { fact -> FieldDescriptor? in
            guard !contextFields.contains(fact.id), let field = descriptor.field(fact.id),
                let provenance = FieldEnvelope.of(row.raw, field: field)?.decision?.provenance
            else { return nil }
            switch provenance {
            case .inherited, .default: return field
            default: return nil
            }
        }
        return Layout(
            presentation: presentation,
            title: title ?? mobile.flatMap { candidates($0.title).first?.value } ?? titleParts.title,
            status: status, facts: facts,
            subtitleText: subtitleText.flatMap {
                EntityRowPresentation.isVisibleListFactValue($0) ? $0 : nil
            },
            rail: rail, trailingValue: trailingValue, date: date,
            needsData: EntityRowPresentation.needsData(in: row.raw),
            state: contextFields.contains(descriptor.presentation.recordState?.field ?? "")
                ? nil : descriptor.recordState(for: row),
            progress: contextFields.contains(descriptor.presentation.recordProgress?.field ?? "")
                ? nil : descriptor.recordProgress(for: row),
            provenanceFields: provenanceFields)
    }

    package var body: some View {
        let layout = layout
        let presentation = layout.presentation
        CompactEntityRow(
            title: layout.title, imageURL: showsLeadingImage ? presentation.imageURL : nil,
            symbol: EntityCatalog[key].recordSymbol(in: row),
            emoji: showsLeadingImage ? EntityCatalog[key].recordEmoji(in: row) : nil,
            people: showsLeadingImage ? rowPeople(imageURL: presentation.imageURL) : [],
            entityBadge: entityBadge ? key : nil,
            titleIdentifier: "entity.row.title.\(key.rawValue).\(row.id)",
            titleLineLimit: role == .list ? RecordRowMetrics.titleLineLimit : nil,
            contextLineLimit: role == .list ? 1 : nil,
            showsFallbackImage: showsLeadingImage && showsFallbackImage
        ) {
            // CompactEntityRow owns line 2's one-line clamp; a nested limit here would still
            // truncate context there.
            HStack(alignment: role == .list ? .center : .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                if let marker = currentMarker { CurrentDeviceBadge(label: marker) }
                FieldValueStatus(raw: row.raw)
                if let status = layout.status { statusMark(status) }
                if layout.needsData {
                    Circle().fill(CubbyTokens.warning).frame(width: 6, height: 6)
                }
                let facts = lineItems(layout).map(\.text)
                if !facts.isEmpty {
                    Text(facts.joined(separator: " · "))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        } rail: {
            if let accessory {
                accessoryView(accessory)
            } else if !layout.rail.isEmpty {
                RecordRailColumns(cells: layout.rail)
            } else {
                if let value = layout.trailingValue {
                    InheritedMarker.text(value.segments)
                        .monospacedDigit()
                        .accessibilityLabel(value.spokenValue)
                }
                if let date = layout.date?.dateValue {
                    DateDisplay(date, relativeOnly: true)
                }
            }
        } supplement: {
            if let note { noteLine(note) }
            if layout.state != nil || layout.progress != nil {
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    if let state = layout.state { StatusPill(state: state) }
                    if let progress = layout.progress {
                        ProgressMeter(value: progress, variant: .row, paused: layout.state?.role == .paused)
                    }
                }
            }
            if !layout.provenanceFields.isEmpty {
                ForEach(layout.provenanceFields, id: \.key) { field in
                    FieldProvenanceCaption(raw: row.raw, field: field)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            accessibilityText(for: layout)
                + (FieldValueStatus.isUpdating(in: row.raw)
                    ? ", " + FieldEnvelopePresentation.staleLabel : ""))
    }

    /// Line 2 after the status mark, at most two items in a list: Needs data, the declared
    /// breadcrumb (a Product's placement), the subtitle, then the remaining facts. A related row
    /// keeps every item, its facts most useful first. `spoken` labels a fact.
    private func lineItems(_ layout: Layout) -> [(text: String, spoken: String)] {
        let descriptor = EntityCatalog[key]
        let breadcrumb = descriptor.presentation.heroBreadcrumb
        func item(_ fact: EntityRowPresentation.Fact) -> (text: String, spoken: String) {
            (
                EntityRowPresentation.lineText(fact),
                "\(descriptor.field(fact.id)?.label ?? fact.id): \(fact.spokenValue)"
            )
        }
        var items: [(text: String, spoken: String)] = []
        guard role == .list else {
            if layout.needsData { items.append(("Needs data", "Needs data")) }
            items += EntityRowPresentation.mostUsefulFirst(layout.facts, descriptor: descriptor).map { fact in
                (EntityRowPresentation.relatedText(fact, descriptor: descriptor), item(fact).spoken)
            }
            if let subtitle = layout.subtitleText { items.append((subtitle, subtitle)) }
            return items
        }
        if layout.needsData { items.append(("Needs data", "Needs data")) }
        if let lead = layout.facts.first(where: { $0.id == breadcrumb }) { items.append(item(lead)) }
        if let subtitle = layout.subtitleText { items.append((subtitle, subtitle)) }
        items += layout.facts.filter { $0.id != breadcrumb }.map(item)
        guard accessory != nil else { return Array(items.prefix(2)) }
        let trailing = trailingItems(layout)
        return Array(items.prefix(max(1, 3 - trailing.count))) + trailing
    }

    /// The trailing edge's values as line 2 reads them when an accessory holds that edge.
    private func trailingItems(_ layout: Layout) -> [(text: String, spoken: String)] {
        let descriptor = EntityCatalog[key]
        var items = layout.rail.compactMap { cell in
            cell.value.map { (text: "\(cell.label) \($0)", spoken: "\(cell.label): \($0)") }
        }
        for fact in [layout.trailingValue, layout.date].compactMap(\.self) {
            let text = fact.dateValue.flatMap { DatePresentation.value($0)?.text } ?? fact.value
            let label = descriptor.field(fact.id)?.label ?? fact.id
            items.append((EntityRowPresentation.lineText(fact), "\(label): \(text)"))
        }
        return items
    }

    @ViewBuilder private func accessoryView(_ accessory: Accessory) -> some View {
        switch accessory {
        case .action(let label):
            Text(label)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CubbyTokens.interaction)
                .fixedSize()
        case .choice(let isSelected):
            if isSelected {
                Image(.check)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.interaction)
            }
        }
    }

    /// Extracts person identities for a `ledgerParty` or `ledgerTransfer` row, resolving member
    /// photos from the shared session roster without per-row fetches.
    package static func people(
        for key: EntityKey,
        row: EntityRow,
        imageURL: URL? = nil,
        photoURL: (String?) -> URL?
    ) -> [PersonIdentity] {
        switch key {
        case .ledgerParty:
            return PeopleMark.people(
                key: key,
                id: row.id,
                title: row.title,
                imageURL: imageURL ?? row.imageURL ?? photoURL(row.id))
        case .ledgerTransfer:
            let fromName =
                row.raw.recordValue("fromPartyName")?.stringValue?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let toName =
                row.raw.recordValue("toPartyName")?.stringValue?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !fromName.isEmpty, !toName.isEmpty {
                let fromID = row.raw.recordValue("fromPartyId")?.stringValue
                let toID = row.raw.recordValue("toPartyId")?.stringValue
                return PeopleMark.deduplicated([
                    PersonIdentity(id: fromID, name: fromName, imageURL: photoURL(fromID)),
                    PersonIdentity(id: toID, name: toName, imageURL: photoURL(toID)),
                ])
            }
            return PeopleMark.inTransferTitle(row.title)
        default:
            return []
        }
    }

    private func rowPeople(imageURL: URL?) -> [PersonIdentity] {
        Self.people(
            for: key,
            row: row,
            imageURL: imageURL,
            photoURL: { appModel?.memberPhotos.photoURL(for: $0) })
    }

    private func noteLine(_ note: Note) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            if note.isSuggestion {
                Image(.ai).imageScale(.small).foregroundStyle(CubbyTokens.proposalBorder)
            }
            Text(note.text)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// The status word with its declared glyph; color is never its only channel.
    private func statusMark(_ status: EntityRowPresentation.Status) -> some View {
        let tint = CubbyTokens.optionColor(status.option?.color) ?? CubbyTokens.graphiteSecondary
        return HStack(spacing: CubbyTokens.Space.xs) {
            Image(status.option?.glyph ?? .valuePresent)
                .imageScale(.small)
                .foregroundStyle(tint)
            Text(status.text)
                .foregroundStyle(tint.mix(with: CubbyTokens.foreground, by: 0.35, in: .device))
        }
        .fixedSize()
    }

    private var currentMarker: String? {
        appModel?.currentMarkerLabel(for: key, row: row)
    }

    private func accessibilityText(for layout: Layout) -> String {
        let descriptor = EntityCatalog[key]
        func label(_ id: String) -> String { descriptor.field(id)?.label ?? id }
        var parts = [layout.title]
        if let marker = currentMarker { parts.append(marker) }
        if let status = layout.status { parts.append(status.text) }
        if let state = layout.state {
            parts.append(([state.label] + [state.trailing].compactMap { $0 }).joined(separator: ", "))
        }
        if let progress = layout.progress { parts.append(progress.label) }
        parts += lineItems(layout).map(\.spoken)
        if let note { parts.append(note.text) }
        // Line 2 already spoke the trailing values an accessory displaced.
        if let accessory {
            switch accessory {
            case .action(let label): parts.append(label)
            case .choice(true): parts.append("Selected")
            case .choice(false): break
            }
            return parts.joined(separator: ", ")
        }
        parts += layout.rail.compactMap { cell in
            cell.value.map {
                (["\(cell.label): \($0)"] + [cell.sub].compactMap { $0 }).joined(separator: ", ")
            }
        }
        if let value = layout.trailingValue { parts.append("\(label(value.id)): \(value.spokenValue)") }
        if let date = layout.date {
            let value = date.dateValue.flatMap { DatePresentation.value($0)?.text } ?? date.spokenValue
            parts.append("\(label(date.id)): \(value)")
        }
        for field in layout.provenanceFields {
            if let provenanceText = FieldProvenanceCaption.spokenText(raw: row.raw, field: field) {
                parts.append(provenanceText)
            }
        }
        return parts.joined(separator: ", ")
    }
}
