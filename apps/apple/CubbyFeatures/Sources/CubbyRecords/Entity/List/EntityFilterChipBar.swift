import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The list's active filters as removable chips under search, one per "is" and "is not" side
/// (the same conditions the filter sheet opens with). A chip only removes: its glyph says so and
/// tapping it reloads the list without that side. Editing is the separate trailing Edit control,
/// which opens the filter sheet.
struct EntityFilterChipBar: View {
    let descriptor: EntityDescriptor
    let filters: EntityFilterState
    var onEdit: (() -> Void)? = nil
    let apply: (EntityFilterState) -> Void

    @Environment(AppModel.self) private var appModel
    @State private var names = RecordSelectionResolver()

    var body: some View {
        let chips = EntityFilterDraft.chips(in: descriptor, state: filters, recordName: names.name)
        if !chips.isEmpty {
            // Edit stays pinned outside the scroll, so it is reachable however many chips there are.
            HStack(spacing: FieldGuideTokens.Space.xs) {
                ScrollView(.horizontal) {
                    HStack(spacing: FieldGuideTokens.Space.xs) {
                        ForEach(chips) { chip in chipButton(chip) }
                    }
                    .padding(.leading, FieldGuideTokens.Space.md)
                    .padding(.trailing, onEdit == nil ? FieldGuideTokens.Space.md : 0)
                }
                .scrollIndicators(.hidden)
                if let onEdit {
                    Button("Edit", systemImage: "line.3.horizontal.decrease.circle", action: onEdit)
                        .font(.footnote)
                        .buttonStyle(.borderless)
                        .fixedSize()
                        .frame(minHeight: FieldGuideTokens.hitTarget)
                        .padding(.trailing, FieldGuideTokens.Space.md)
                        .accessibilityLabel("Edit filters")
                        .accessibilityIdentifier("browse.\(descriptor.key.rawValue).chip.edit")
                }
            }
            .background(.background)
            .overlay(alignment: .bottom) { Divider() }
            .task(id: filters) {
                await names.resolve(filters: filters, of: descriptor, client: appModel.client)
            }
        }
    }

    /// The chip text is capped so its remove glyph always shows; the full condition stays the
    /// accessibility label and the Mac tooltip.
    private func chipButton(_ chip: EntityFilterDraft.Chip) -> some View {
        Button {
            var draft = EntityFilterDraft(filters)
            draft.remove(chip, in: descriptor)
            apply(draft.state)
        } label: {
            HStack(spacing: FieldGuideTokens.Space.xs) {
                Text(shortLabel(chip))
                    .lineLimit(1)
                    .truncationMode(.tail)
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                    .layoutPriority(1)
            }
            .font(.footnote)
            .frame(maxWidth: Self.chipMaxWidth)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, FieldGuideTokens.Space.sm)
            .padding(.vertical, FieldGuideTokens.Space.xs)
            .background(Capsule().fill(FieldGuideTokens.inset))
            .overlay(Capsule().strokeBorder(FieldGuideTokens.hairline))
            #if os(iOS)
                .frame(minHeight: FieldGuideTokens.touchTarget)
            #else
                .padding(.vertical, FieldGuideTokens.Space.xs)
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
