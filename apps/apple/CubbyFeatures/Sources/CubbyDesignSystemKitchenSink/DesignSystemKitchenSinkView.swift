import CubbyDesignSystem
import CubbyKitCore
import SwiftUI

/// Exhaustive, production-available Sunroom Hybrid design system kitchen sink for macOS, iOS, and
/// iPadOS. Accepts optional `entityChromeEntries` so the app target can inject previews of
/// higher-module controls (`EntityRefPill`, `OpenOnWebButton`) without breaking module layering.
package struct DesignSystemKitchenSinkView: View {
    private let initialLayer: String?
    private let entityChromeEntries: [DesignSystemCatalogEntry]
    @Environment(\.colorScheme) private var colorScheme
    @State private var searchText = ""
    @State private var filter: KitchenSinkFilter
    @State private var appearance: KitchenSinkAppearance = .app
    @State private var textSize: KitchenSinkTextSize = .app
    @State private var worstCase = false
    @State private var reduceMotion = false
    @State private var deckDragging = false

    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    package init(
        initialLayer: String? = nil,
        entityChromeEntries: [DesignSystemCatalogEntry] = []
    ) {
        self.initialLayer = initialLayer
        self.entityChromeEntries = entityChromeEntries
        _filter = State(initialValue: KitchenSinkFilter.from(queryValue: initialLayer))
    }

    private var supportsSideBySide: Bool {
        #if os(macOS)
            true
        #else
            horizontalSizeClass == .regular
        #endif
    }

    private var availableAppearances: [KitchenSinkAppearance] {
        supportsSideBySide ? KitchenSinkAppearance.allCases : [.app, .light, .warmDark]
    }

    private var effectiveAppearance: KitchenSinkAppearance {
        (appearance == .sideBySide && !supportsSideBySide) ? .app : appearance
    }

    private var style: KitchenSinkStyle {
        KitchenSinkStyle(colorScheme: effectiveAppearance.scheme ?? colorScheme)
    }

    private var config: KitchenSinkConfig {
        KitchenSinkConfig(worstCase: worstCase, reduceMotion: reduceMotion)
    }

    private var trimmedSearch: String {
        searchText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var filteredLayers: [DesignSystemLayer] {
        switch filter {
        case .all:
            DesignSystemLayer.allCases
        case .entityChrome, .audit:
            []
        default:
            filter.layer.map { [$0] } ?? []
        }
    }

    private var matchingEntityChrome: [DesignSystemCatalogEntry] {
        guard filter == .all || filter == .entityChrome else { return [] }
        return entityChromeEntries.filter { $0.matches(query: trimmedSearch) }
    }

    private var showsEntityChromePlaceholder: Bool {
        filter == .entityChrome && entityChromeEntries.isEmpty
    }

    private var showsAuditTable: Bool {
        filter == .all || filter == .audit
    }

    package var body: some View {
        VStack(spacing: 0) {
            sandboxControlsBar
            Divider()
            ScrollView {
                Group {
                    if effectiveAppearance == .sideBySide {
                        HStack(alignment: .top, spacing: KitchenSinkStyle.cardGap) {
                            previewColumn(label: "Light", scheme: .light)
                            previewColumn(label: "Warm Dark", scheme: .dark)
                        }
                        .padding(CubbyTokens.Space.md)
                    } else {
                        catalogStack(style: style)
                            .padding(CubbyTokens.Space.md)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(style.canvas)
                            .previewAppearance(effectiveAppearance.scheme)
                    }
                }
                .previewDynamicType(textSize.dynamicTypeSize)
                .environment(\.previewReduceMotion, reduceMotion)
            }
            .scrollDisabled(deckDragging)
            .onPreferenceChange(ReviewDeckDraggingKey.self) { deckDragging = $0 }
            .background(style.canvas)
            .cubbyScreen()
        }
        .background(style.canvas)
        .navigationTitle("Design System")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .onChange(of: initialLayer) { _, next in
            filter = KitchenSinkFilter.from(queryValue: next)
        }
    }

    // MARK: Sandbox controls bar

    private var sandboxControlsBar: some View {
        VStack(alignment: .leading, spacing: KitchenSinkStyle.cardGap) {
            HStack(spacing: CubbyTokens.Space.sm) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Image(systemName: "magnifyingglass")
                        .font(.footnote)
                        .foregroundStyle(style.secondaryInk)
                        .accessibilityHidden(true)
                    TextField("Filter by title, layer, or file path", text: $searchText)
                        .textFieldStyle(.plain)
                        .font(.subheadline)
                        .accessibilityIdentifier("kitchenSink.search")
                    if !searchText.isEmpty {
                        Button {
                            searchText = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(style.secondaryInk)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear search")
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.sm)
                .padding(.vertical, 6)
                .frame(minHeight: style.controlHeight)
                .background(
                    style.well,
                    in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                        .strokeBorder(
                            style.inputBorder,
                            lineWidth: CubbyTokens.hairlineWidth
                        )
                )
            }

            ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(KitchenSinkFilter.allCases) { option in
                        let selected = option == filter
                        Button {
                            filter = option
                        } label: {
                            Text(option.title)
                                .font(.caption.weight(selected ? .semibold : .medium))
                                .foregroundStyle(selected ? style.onAccent : style.ink)
                                .padding(.horizontal, CubbyTokens.Space.sm + 2)
                                .padding(.vertical, 5)
                                .background(
                                    Capsule().fill(selected ? style.accent : style.sheet)
                                )
                                .overlay(
                                    Capsule().strokeBorder(
                                        selected ? .clear : style.hairline,
                                        lineWidth: CubbyTokens.hairlineWidth
                                    )
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }
            }
            .scrollIndicators(.hidden)

            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                controlGroup("Appearance") {
                    Picker("Appearance", selection: $appearance) {
                        ForEach(availableAppearances) { mode in
                            Text(mode.title).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(maxWidth: supportsSideBySide ? 320 : 230)
                }

                controlGroup("Type") {
                    Picker("Dynamic Type", selection: $textSize) {
                        ForEach(KitchenSinkTextSize.allCases) { size in
                            Text(size.title).tag(size)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(maxWidth: 250)
                }

                Toggle("Worst-case", isOn: $worstCase)
                    .toggleStyle(.switch)
                    .controlSize(.small)
                    .font(.caption.weight(.medium))

                Toggle("Reduce motion", isOn: $reduceMotion)
                    .toggleStyle(.switch)
                    .controlSize(.small)
                    .font(.caption.weight(.medium))
            }
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .foregroundStyle(style.ink)
        .background(style.tray)
        .previewAppearance(effectiveAppearance.scheme)
    }

    private func controlGroup<Content: View>(
        _ label: String, @ViewBuilder content: () -> Content
    ) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(style.secondaryInk)
            content()
        }
    }

    // MARK: Preview columns

    private func previewColumn(label: String, scheme: ColorScheme) -> some View {
        let style = KitchenSinkStyle(colorScheme: scheme)

        return VStack(alignment: .leading, spacing: KitchenSinkStyle.cardGap) {
            HStack {
                Text(label)
                    .font(.cubbyTitle)
                    .foregroundStyle(style.ink)
                Spacer()
                StatusPill(
                    text: scheme == .dark ? "Warm Dark" : "Light",
                    tone: .neutral,
                    symbol: scheme == .dark ? "moon.fill" : "sun.max.fill"
                )
            }
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .kitchenSinkSheet(style)

            catalogStack(style: style)
        }
        .padding(CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(
            style.canvas,
            in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray, style: .continuous)
                .strokeBorder(style.hairline, lineWidth: CubbyTokens.hairlineWidth)
        )
        .previewAppearance(scheme)
    }

    // MARK: Continuous un-virtualized catalog

    private func catalogStack(style: KitchenSinkStyle) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
            let matchingRenderedCount = filteredLayers.reduce(0) { total, layer in
                total + renderedEntries(in: layer).count
            }
            let auditMatches = DesignSystemCatalog.entries.filter { $0.matches(query: trimmedSearch) }

            if filter == .all && trimmedSearch.isEmpty {
                KitchenSinkTaskPreview(config: config)
            }

            ForEach(filteredLayers) { layer in
                let entries = renderedEntries(in: layer)
                if !entries.isEmpty {
                    VStack(alignment: .leading, spacing: KitchenSinkStyle.cardGap) {
                        KitchenSinkLayerHeader(
                            title: layer.title,
                            symbol: layer.symbol,
                            count: entries.count
                        )
                        ForEach(entries) { entry in
                            KitchenSinkSpecimenCard(entry: entry) {
                                entry.makeBody(config)
                            }
                        }
                    }
                }
            }

            if !matchingEntityChrome.isEmpty || showsEntityChromePlaceholder {
                VStack(alignment: .leading, spacing: KitchenSinkStyle.cardGap) {
                    KitchenSinkLayerHeader(
                        title: "Entity Chrome",
                        symbol: "link.badge.plus",
                        count: matchingEntityChrome.count,
                        subtitle:
                            "Curated controls from CubbyRecords & CubbyAppCore injected by the app target."
                    )
                    if matchingEntityChrome.isEmpty {
                        SheetCard {
                            Text("No entity chrome injected in this preview host.")
                                .font(.subheadline)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    } else {
                        ForEach(matchingEntityChrome) { entry in
                            KitchenSinkSpecimenCard(entry: entry) {
                                entry.makeBody(config)
                            }
                        }
                    }
                }
            }

            let hasVisibleAudit = showsAuditTable && !auditMatches.isEmpty
            if matchingRenderedCount == 0
                && matchingEntityChrome.isEmpty
                && !showsEntityChromePlaceholder
                && !hasVisibleAudit
            {
                ContentUnavailableView(
                    "No matching specimens",
                    systemImage: "magnifyingglass",
                    description: Text("Try clearing the search query or switching back to All.")
                )
            }

            if hasVisibleAudit {
                completenessAuditSection(filteredEntries: auditMatches, style: style)
            }
        }
    }

    private func renderedEntries(in layer: DesignSystemLayer) -> [DesignSystemCatalogEntry] {
        DesignSystemCatalog.entries(in: layer).filter { $0.isRendered && $0.matches(query: trimmedSearch) }
    }

    // MARK: Completeness Audit Table

    private func completenessAuditSection(
        filteredEntries: [DesignSystemCatalogEntry], style: KitchenSinkStyle
    ) -> some View {
        let totalFiles = DesignSystemCatalog.allRegisteredFiles.count
        let renderedFileCount = DesignSystemCatalog.renderedEntries.flatMap(\.files).count
        let supportFileCount = DesignSystemCatalog.nonVisualEntries.flatMap(\.files).count

        return VStack(alignment: .leading, spacing: KitchenSinkStyle.cardGap) {
            KitchenSinkLayerHeader(
                title: "Completeness Audit",
                symbol: "checklist",
                count: totalFiles,
                subtitle:
                    "\(totalFiles) files · \(renderedFileCount) rendered · \(supportFileCount) internal-support (enforced by DesignSystemCatalogCompletenessTests)"
            )

            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(filteredEntries.enumerated()), id: \.element.id) { index, entry in
                    if index > 0 { SheetCardDivider(inset: CubbyTokens.Space.md) }
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                            Text(entry.files.joined(separator: ", "))
                                .font(.cubbyCode)
                                .foregroundStyle(style.ink)
                                .textSelection(.enabled)
                            Spacer(minLength: CubbyTokens.Space.xs)
                            StatusPill(
                                text: entry.statusLabel,
                                tone: entry.isRendered ? .positive : .neutral,
                                symbol: entry.isRendered ? "checkmark.circle.fill" : "wrench.adjustable"
                            )
                        }
                        HStack(spacing: CubbyTokens.Space.xs) {
                            Text(entry.categoryTitle)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(style.secondaryInk)
                            Text("·")
                                .font(.caption2)
                                .foregroundStyle(style.secondaryInk)
                            Text(entry.nonVisualReason ?? entry.title)
                                .font(.caption)
                                .foregroundStyle(style.secondaryInk)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .padding(.vertical, CubbyTokens.Space.xs)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .kitchenSinkSheet(style)
        }
    }
}
