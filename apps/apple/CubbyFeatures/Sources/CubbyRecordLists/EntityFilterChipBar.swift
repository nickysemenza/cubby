import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// The list's active filters as removable chips under search, one per "is" and "is not" side
/// (the same conditions the filter sheet opens with). A chip only removes: its glyph says so and
/// tapping it reloads the list without that side. Editing is the separate trailing Edit control,
/// which opens the filter sheet. When several filters together match nothing, the bar names the
/// ones whose removal alone brings records back.
struct EntityFilterChipBar: View {
    let descriptor: EntityDescriptor
    let filters: EntityFilterState
    let query: String?
    let empty: Bool
    var onEdit: (() -> Void)? = nil
    let apply: (EntityFilterState) -> Void

    @Environment(AppModel.self) private var appModel
    @State private var names = RecordSelectionResolver()
    @State private var counts = EntityFilterCounts()

    var body: some View {
        let chips = EntityFilterDraft.chips(in: descriptor, state: filters, recordName: names.name)
        if !chips.isEmpty {
            // Edit stays pinned outside the scroll, so it is reachable however many chips there are.
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ScrollView(.horizontal) {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            ForEach(chips) { chip in chipButton(chip) }
                        }
                        .padding(.leading, CubbyTokens.Space.md)
                        .padding(.trailing, onEdit == nil ? CubbyTokens.Space.md : 0)
                    }
                    .scrollIndicators(.hidden)
                    if let onEdit {
                        Button("Edit", systemImage: CubbyIcon.filter.systemName, action: onEdit)
                            .font(.footnote)
                            .buttonStyle(.borderless)
                            .fixedSize()
                            .frame(minHeight: CubbyTokens.hitTarget)
                            .padding(.trailing, CubbyTokens.Space.md)
                            .accessibilityLabel("Edit filters")
                            .accessibilityIdentifier("browse.\(descriptor.key.rawValue).chip.edit")
                    }
                }
                recovery(chips)
            }
            .background(.background)
            .overlay(alignment: .bottom) { Divider() }
            .task(id: filters) {
                await names.resolve(filters: filters, of: descriptor, client: appModel.client)
            }
            .task(id: countKey(chips)) {
                // With one filter, its own chip and the list's Clear filters are the recovery.
                guard empty, chips.count > 1 else { return }
                await counts.load(
                    filters, of: descriptor, query: query, revision: countRevision, client: appModel.client)
            }
        }
    }

    private struct CountKey: Hashable {
        let filters: EntityFilterState
        let query: String?
        let counted: Bool
        let revision: Int
    }

    private var countRevision: Int { appModel.entityRevision(of: [descriptor.key]) }

    /// Recounts when the filters change or a record of this entity was written.
    private func countKey(_ chips: [EntityFilterDraft.Chip]) -> CountKey {
        CountKey(
            filters: filters, query: query, counted: empty && chips.count > 1,
            revision: countRevision)
    }

    @ViewBuilder
    private func recovery(_ chips: [EntityFilterDraft.Chip]) -> some View {
        // Records still waiting on a derived result might match, so they are not claimed as none.
        if empty, chips.count > 1,
            let total = counts.total(for: filters, query: query, revision: countRevision), total.known == 0,
            total.unresolved == 0, !counts.recoveries.isEmpty
        {
            VStack(alignment: .leading, spacing: 0) {
                Text("No \(descriptor.plural.lowercased()) match all of these filters.")
                    .foregroundStyle(.secondary)
                EntityFilterRecoveryRows(
                    descriptor: descriptor, chips: chips,
                    recoveries: Array(counts.recoveries.prefix(Self.recoveryLimit))
                ) { chip in
                    var draft = EntityFilterDraft(filters)
                    draft.remove(chip, in: descriptor)
                    apply(draft.state)
                }
            }
            .font(.footnote)
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.xs)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("browse.\(descriptor.key.rawValue).filter-recovery")
        }
    }

    /// The rest are in the filter sheet, one Edit away.
    private static let recoveryLimit = 3

    /// The chip text is capped so its remove glyph always shows; the full condition stays the
    /// accessibility label and the Mac tooltip.
    private func chipButton(_ chip: EntityFilterDraft.Chip) -> some View {
        Button {
            var draft = EntityFilterDraft(filters)
            draft.remove(chip, in: descriptor)
            apply(draft.state)
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(chip.icon)
                    .imageScale(.small)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text(shortLabel(chip))
                    .lineLimit(1)
                    .truncationMode(.tail)
                Image(.clear)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                    .layoutPriority(1)
            }
            .font(.footnote)
            .frame(maxWidth: Self.chipMaxWidth)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(Capsule().fill(CubbyTokens.well))
            .overlay(Capsule().strokeBorder(CubbyTokens.hairline))
            #if os(iOS)
                .frame(minHeight: CubbyTokens.touchTarget)
            #else
                .padding(.vertical, CubbyTokens.Space.xs)
            #endif
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(chip.label)
        .accessibilityLabel("Remove filter \(chip.label)")
        .accessibilityIdentifier("browse.\(descriptor.key.rawValue).chip.\(chip.id)")
    }

    private static let chipMaxWidth: CGFloat = 260

    /// More than two picked values read as the first and a count: "Purpose is Account sync + 10
    /// more". Anything else keeps the sheet's own sentence.
    private func shortLabel(_ chip: EntityFilterDraft.Chip) -> String {
        guard let filter = descriptor.filters.first(where: { $0.columnId == chip.columnId }),
            filter.kind == .multiselect || filter.kind == .idMulti
        else { return chip.label }
        let draft = EntityFilterDraft(filters)
        if chip.side == .include, !draft.includesSubtree(filter) { return chip.label }
        var values = draft.values(filter, side: chip.side)
        if chip.side == .include {
            switch draft.presence(filter) {
            case EntityFilterDraft.anyValue: values.append("Any value")
            case EntityFilterDraft.noValue: values.append("No value")
            default: break
            }
        }
        guard values.count > 2, let first = values.first else { return chip.label }
        let labels = Dictionary(
            EntityFilterDraft.options(for: filter, in: descriptor).map { ($0.value, $0.label) },
            uniquingKeysWith: { first, _ in first })
        let firstName =
            labels[first]
            ?? EntityFilterDraft.displayName(forFilterValue: first, in: filter, recordName: names.name)
        let verb = chip.side == .include ? "is" : "is not"
        let label = EntityFilterDraft.label(for: filter, in: descriptor)
        return "\(label) \(verb) \(firstName) + \(values.count - 1) more"
    }
}
