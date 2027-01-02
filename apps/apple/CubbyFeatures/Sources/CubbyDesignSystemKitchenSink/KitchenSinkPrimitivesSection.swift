import CubbyDesignSystem
import CubbyKitCore
import SwiftUI

/// Layer 2 — Primitives specimens (`CubbyButton`, `StatusPill`, `ActionChip`, `ChipCluster`,
/// `Separator`, `ChoiceStrip`, `BadgeCount`, `ProductFamilyIndicator`, `ColorSwatch`, `cubbyField`).
enum KitchenSinkPrimitivesSection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "cubbyButton",
            layer: .primitives,
            title: "CubbyButton & CubbyButtonStyle",
            files: ["Primitives/CubbyButton.swift"],
            summary:
                "Primary, secondary, quiet, and destructive buttons: native capsules on iOS, 28pt rounded controls on Mac, with platform hit targets and a full-width option."
        ) { CubbyButtonSpecimen(config: $0) },
        .rendered(
            "cubbySectionHeader",
            layer: .primitives,
            title: "CubbySectionHeader",
            files: ["Primitives/CubbySectionHeader.swift"],
            summary:
                "Shared non-List section heading across Today, detail groups, inspector panels, and editorial blocks."
        ) { CubbySectionHeaderSpecimen(config: $0) },
        .rendered(
            "statusPill",
            layer: .primitives,
            title: "StatusPill, KindExplanation & Eyebrow",
            files: ["Primitives/StatusPill.swift"],
            summary:
                "Condition, record-state (8 roles in row/header sizes), and kind pills, plus KindExplanation disclosure and Text.cubbyEyebrow()."
        ) { StatusPillSpecimen(config: $0) },
        .rendered(
            "actionChip",
            layer: .primitives,
            title: "ActionChip & ActionOutcome",
            files: ["Primitives/ActionChip.swift"],
            summary: "Action colour channel chips for pending create, link, change, and remove outcomes."
        ) { ActionChipSpecimen(config: $0) },
        .rendered(
            "chipCluster",
            layer: .primitives,
            title: "ChipCluster",
            files: ["Primitives/ChipCluster.swift"],
            summary:
                "Single-line horizontal chip cluster that folds the rest behind a +N more button, which opens them in a popover."
        ) { ChipClusterSpecimen(config: $0) },
        .rendered(
            "separator",
            layer: .primitives,
            title: "Separator",
            files: ["Primitives/Separator.swift"],
            summary:
                "The one hairline: full bleed or inset between rows, upright between figures, or a strong 2pt ink rule."
        ) { SeparatorSpecimen(config: $0) },
        .rendered(
            "choiceStrip",
            layer: .primitives,
            title: "ChoiceStrip",
            files: ["Primitives/ChoiceStrip.swift"],
            summary: "Segmented picker on iOS and plain button strip on macOS for one-of-N row switchers."
        ) { ChoiceStripSpecimen(config: $0) },
        .rendered(
            "cubbyField",
            layer: .primitives,
            title: "cubbyField input chrome",
            files: ["Primitives/CubbyField.swift"],
            summary:
                "Free-standing text and search fields: sheet fill, input edge with Mac hover, a 2pt Orchard focus ring and a destructive invalid ring at the shared control height."
        ) { CubbyFieldSpecimen(config: $0) },
        .rendered(
            "nativeCountBadge",
            layer: .primitives,
            title: "BadgeCount",
            files: ["Primitives/BadgeCount.swift"],
            summary: "Plain, muted, monospaced-digit trailing record counts with no badge box."
        ) { NativeCountBadgeSpecimen(config: $0) },
        .rendered(
            "productFamilyIndicator",
            layer: .primitives,
            title: "ProductFamilyIndicator",
            files: ["Primitives/ProductFamilyIndicator.swift"],
            summary: "A folded product family's count capsule and chevron; the parent owns the tap."
        ) { ProductFamilyIndicatorSpecimen(config: $0) },
        .rendered(
            "colorSwatch",
            layer: .primitives,
            title: "ColorSwatch & ColorLabel",
            files: ["Primitives/ColorSwatch.swift"],
            summary:
                "A product color's shade beside its own name: solid, split, dashed when unknown, and miniature drawings for clear, multicolor, multi-shade and patterned names."
        ) { ColorSwatchSpecimen(config: $0) },
        .rendered(
            "cubbyIcon",
            layer: .primitives,
            title: "Attribute labels",
            files: ["Primitives/CubbyIcon+SwiftUI.swift"],
            summary: "Field titles preceded by their registry icon."
        ) { config in
            WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
                AttributeLabel("Location", icon: .location)
                AttributeLabel(
                    config.pick("Cost", "Estimated cost including materials and delivery"), icon: .money)
            }
        },
    ]
}

private struct CubbyFieldSpecimen: View {
    let config: KitchenSinkConfig
    @FocusState private var isFocused: Bool
    @State private var text = ""
    @State private var search = "seed"

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            TextField(config.pick("Task name", "Task name for the seasonal planting schedule"), text: $text)
                .focused($isFocused)
                .cubbyField(isFocused: isFocused)
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(.search)
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .accessibilityHidden(true)
                TextField("Search", text: $search)
            }
            .cubbyField(isFocused: true)
            TextField("Quantity", text: .constant(config.pick("abc", "not-a-number-quantity-value")))
                .cubbyField(isInvalid: true)
            Text("Interactive · focused · invalid")
                .font(.caption2)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

private struct CubbySectionHeaderSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            CubbySectionHeader(config.pick("Today’s schedule", "Today’s household schedule and errands")) {
                Text("3 items").font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            CubbySectionHeader("Photos", count: "12", icon: .photos, style: .group)
            CubbySectionHeader("All sources in priority order", style: .inspector)
            CubbySectionHeader("Nutrition", style: .editorial) {
                Text("Per serving").font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }
}

private struct CubbyButtonSpecimen: View {
    let config: KitchenSinkConfig
    @State private var tapCount = 0

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                CubbyButton(
                    config.worstCase ? "Approve all 148 pending proposals now" : "Approve",
                    icon: .check,
                    role: .primary
                ) { tapCount += 1 }
                CubbyButton(
                    config.worstCase ? "Review conflicting vendor matches" : "Review",
                    icon: .show,
                    role: .secondary
                ) { tapCount += 1 }
                CubbyButton(
                    config.worstCase ? "Defer until next weekly inventory pass" : "Later",
                    role: .quiet
                ) { tapCount += 1 }
                CubbyButton(
                    config.worstCase ? "Discard all unsaved shelf changes" : "Discard",
                    icon: .delete,
                    role: .destructive
                ) { tapCount += 1 }
            }

            HStack(spacing: CubbyTokens.Space.sm) {
                CubbyButton("Disabled primary", role: .primary) {}
                    .disabled(true)
                CubbyButton("Disabled secondary", role: .secondary) {}
                    .disabled(true)
                Menu("Menu") {
                    Button("Edit", systemImage: CubbyIcon.edit.systemName) { tapCount += 1 }
                    Divider()
                    DestructiveButton("Delete", icon: .delete) { tapCount += 1 }
                }
            }

            CubbyButton(
                config.worstCase
                    ? "Full-width confirmation action with an unusually verbose household prompt"
                    : "Full-width primary CTA",
                icon: .approve,
                role: .primary,
                fullWidth: true
            ) { tapCount += 1 }

            Text("Taps recorded: \(tapCount)")
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

private struct StatusPillSpecimen: View {
    let config: KitchenSinkConfig

    private var stateFixtures: [RecordState] {
        let trailing =
            config.worstCase
            ? "Waiting on upstream reconciliation across 142 unverified receipt lines"
            : "3 items waiting"
        return [
            RecordState(
                option: LabeledOption(value: "needs_you", label: "Needs you", stage: .needsYou),
                reason: config.worstCase
                    ? "Confirm 12 duplicate product matches before posting" : "2 decisions",
                waitReason: nil, waitLabel: nil, jobs: "4 pending review · 1 blocked", stalled: false),
            RecordState(
                option: LabeledOption(value: "stalled", label: "Stalled", stage: .stuck),
                reason: trailing, waitReason: nil, waitLabel: nil, jobs: "2 backing off", stalled: true),
            RecordState(
                option: LabeledOption(value: "failed", label: "Failed", stage: .stuck),
                reason: "HTTP 502 from upstream", waitReason: nil, waitLabel: nil, jobs: nil, stalled: false),
            RecordState(
                option: LabeledOption(value: "running", label: "Running", stage: .working),
                reason: nil, waitReason: "in_progress", waitLabel: "Scanning 18 photos",
                jobs: "2 in progress · 16 queued", stalled: false),
            RecordState(
                option: LabeledOption(value: "queued", label: "Queued", stage: .waiting),
                reason: nil, waitReason: "rate_limit", waitLabel: "Queued · retry in 4m",
                jobs: "14 queued", stalled: false),
            RecordState(
                option: LabeledOption(value: "paused", label: "Paused", stage: .working),
                reason: nil, waitReason: "paused", waitLabel: "Paused by member", jobs: nil, stalled: false),
            RecordState(
                option: LabeledOption(value: "done", label: "Done", stage: .done),
                reason: nil, waitReason: nil, waitLabel: nil, jobs: nil, stalled: false),
            RecordState(
                option: LabeledOption(value: "ended", label: "Cancelled", stage: .ended),
                reason: nil, waitReason: nil, waitLabel: nil, jobs: nil, stalled: false),
        ]
    }

    private var sampleKindOption: LabeledOption {
        LabeledOption(
            value: "photo_inventory",
            label: config.worstCase ? "Household photo inventory & pantry grouping" : "Photo import",
            glyph: .photos
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Condition voice & category option").cubbyEyebrow()
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    StatusPill(text: "Neutral", tone: .neutral, symbol: .incomplete)
                    StatusPill(text: "Complete", tone: .positive, symbol: .success)
                    StatusPill(text: "Needs data", tone: .warning, symbol: .warning).symbolVariant(.fill)
                    StatusPill(text: "Overdue", tone: .urgency, symbol: .overdue).symbolVariant(.fill)
                    StatusPill(text: "Error", tone: .destructive, symbol: .error).symbolVariant(.fill)
                    StatusPill(
                        text: config.worstCase ? "Bulk dry-goods & specialty baking" : "Dry goods",
                        color: CubbyTokens.categoryRamp[2],
                        symbol: .productCategory,
                        category: true
                    )
                }
            }

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("State voice (.row size)").cubbyEyebrow()
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    ForEach(stateFixtures, id: \.option.value) { state in
                        StatusPill(state: state, size: .row)
                    }
                }
            }

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("State voice (.header size with live jobs)").cubbyEyebrow()
                StatusPill(state: stateFixtures[0], size: .header)
                StatusPill(state: stateFixtures[3], size: .header)
            }

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Kind voice & KindExplanation").cubbyEyebrow()
                StatusPill(kind: sampleKindOption)
                KindExplanation(
                    option: sampleKindOption,
                    explanation: KitchenSinkFixtures.sampleOptionExplanation(worstCase: config.worstCase)
                )
            }
        }
    }
}

private struct ActionChipSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
            ForEach(ActionOutcome.allCases, id: \.self) { outcome in
                ActionChip(outcome: outcome, text: label(for: outcome))
            }
        }
    }

    private func label(for outcome: ActionOutcome) -> String {
        switch (outcome, config.worstCase) {
        case (.create, false): "Create product"
        case (.create, true): "Create normalized pantry product with GTIN-14"
        case (.link, false): "Link receipt"
        case (.link, true): "Link to existing Costco wholesale purchase order"
        case (.change, false): "Update quantity"
        case (.change, true): "Change storage location from Garage Bin 4 to Pantry"
        case (.remove, false): "Remove duplicate"
        case (.remove, true): "Remove superseded unconfirmed unit mapping"
        }
    }
}

private struct SeparatorSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text(config.pick("Full bleed", "Full bleed, between two blocks that share one sheet"))
            Separator()
            Text("Inset to the row’s text").padding(.leading, CubbyTokens.Space.md)
            Separator(inset: CubbyTokens.Space.md)
            HStack(spacing: CubbyTokens.Space.md) {
                Text("$41.90")
                Separator(.vertical)
                Text("12 items")
            }
            .font(.cubbyData)
            .fixedSize(horizontal: false, vertical: true)
            Separator(strong: true)
        }
        .font(.caption)
    }
}

private struct ChipClusterSpecimen: View {
    let config: KitchenSinkConfig

    private struct TagItem: Identifiable {
        let id: String
        let name: String
        let tone: StatusPill.Tone
    }

    private var tags: [TagItem] {
        if config.worstCase {
            return [
                TagItem(id: "1", name: "Organic Whole-Grain", tone: .positive),
                TagItem(id: "2", name: "Pantry Shelf B-14", tone: .neutral),
                TagItem(id: "3", name: "Expiring Soon", tone: .warning),
                TagItem(id: "4", name: "Low Stock Alert", tone: .destructive),
                TagItem(id: "5", name: "Bulk Wholesale", tone: .neutral),
                TagItem(id: "6", name: "Gluten-Free Verified", tone: .positive),
                TagItem(id: "7", name: "Unreconciled Invoice", tone: .warning),
                TagItem(id: "8", name: "Needs Nutrition", tone: .warning),
            ]
        }
        return [
            TagItem(id: "1", name: "Pantry", tone: .neutral),
            TagItem(id: "2", name: "Verified", tone: .positive),
            TagItem(id: "3", name: "Organic", tone: .positive),
            TagItem(id: "4", name: "Low stock", tone: .warning),
            TagItem(id: "5", name: "Baking", tone: .neutral),
        ]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text("Full available width").cubbyEyebrow()
            ChipCluster(tags, label: \.name, more: config.worstCase ? 4 : 0) { tag in
                StatusPill(text: tag.name, tone: tag.tone)
            }

            Text("Constrained width (240 pt)").cubbyEyebrow()
            ChipCluster(tags, label: \.name, more: config.worstCase ? 4 : 0) { tag in
                StatusPill(text: tag.name, tone: tag.tone)
            }
            .frame(maxWidth: 240, alignment: .leading)
            .padding(CubbyTokens.Space.sm)
            .sunroomSurface(.well)
        }
    }
}

private struct ChoiceStripSpecimen: View {
    let config: KitchenSinkConfig
    @State private var mode = "sweep"
    @State private var scale = "1x"

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ChoiceStrip(
                "Count mode",
                selection: $mode,
                options: [
                    ("sweep", config.worstCase ? "Continuous sweep" : "Sweep"),
                    ("recount", config.worstCase ? "Guarded shelf recount" : "Recount"),
                ]
            )
            ChoiceStrip(
                "Recipe yield",
                selection: $scale,
                options: [
                    ("0.5x", "½×"),
                    ("1x", "1×"),
                    ("2x", "2×"),
                    ("custom", config.worstCase ? "Custom weight" : "Custom"),
                ],
                showsTitle: true
            )
            Text("Selected: mode=\(mode), yield=\(scale)")
                .font(.caption.monospaced())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

private struct ProductFamilyIndicatorSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        WellInset {
            ProductFamilyIndicator(label: config.worstCase ? "128 versions" : "3 sizes", expanded: false)
            ProductFamilyIndicator(label: config.worstCase ? "128 versions" : "3 sizes", expanded: true)
        }
    }
}

private struct ColorSwatchSpecimen: View {
    let config: KitchenSinkConfig

    private struct Sample: Decodable, Identifiable {
        let id: String
        let color: ProductColorFact
    }

    /// Facts only arrive decoded, so the samples are written as the server sends them.
    private static let samples: [Sample] = {
        func sample(
            _ id: String, _ pattern: String, _ families: String, _ hexes: String,
            drawing: String? = nil, from: String = "null"
        ) -> String {
            let drawingField = drawing.map { #", "drawing": \#($0)"# } ?? ""
            return """
                { "id": "\(id)", "color": { "name": "\(id)", "families": [\(families)],
                  "pattern": "\(pattern)", "hexes": [\(hexes)]\(drawingField), "from": \(from) } }
                """
        }
        func drawing(_ kind: String, _ hexes: String = "") -> String {
            #"{ "kind": "\#(kind)", "hexes": [\#(hexes)] }"#
        }
        let json = [
            sample("Marine Blue", "solid", #""Blue""#, ##""#0078BF""##, from: #""brand""#),
            sample("Chalk", "solid", #""White""#, ##""#F5F5F3""##, from: #""family""#),
            sample("True Black", "solid", #""Black""#, ##""#1A1A1D""##, from: #""brand""#),
            sample(
                "Black with Yellow Lid", "split", #""Black", "Yellow""#,
                ##""#242428", "#E4BC39""##, from: #""word""#),
            sample("Clear", "unknown", "", "", drawing: drawing("clear")),
            sample(
                "Black/White/Navy", "many", #""Black", "White", "Blue""#, "",
                drawing: drawing("segments", ##""#242428", "#F5F5F3", "#273C60""##)),
            sample(
                "White, green, silver, navy", "many", #""White", "Green", "Silver", "Blue""#, "",
                drawing: drawing("segments", ##""#F5F5F3", "#50804C", "#A7A9AD", "#273C60""##)),
            sample("Multicolor", "unknown", "", "", drawing: drawing("rainbow")),
            sample(
                "Mint stripe", "unknown", #""Green""#, "",
                drawing: drawing("stripe", ##""#9ED9B0", "#F5F5F3""##)),
            sample(
                "Black plaid", "unknown", #""Black""#, "",
                drawing: drawing("plaid", ##""#242428", "#A7A9AD""##)),
            sample(
                "Pink with white dots", "unknown", #""Pink", "White""#, "",
                drawing: drawing("dots", ##""#CF7596", "#F5F5F3""##)),
            sample(
                "White with dark dots", "unknown", #""White", "Black""#, "",
                drawing: drawing("dots", ##""#F5F5F3", "#242428""##)),
            sample(
                "Leopard", "unknown", "", "",
                drawing: drawing("leopard", ##""#D2A565", "#5B3A22""##)),
            sample(
                "Snake print", "unknown", "", "",
                drawing: drawing("snake", ##""#D2A565", "#5B3A22""##)),
            sample("Driftwood", "unknown", "", ""),
            sample("Red / White / Blue", "many", #""Red", "White", "Blue""#, ""),
            sample(
                "Heathered Dusty Rose With Undyed Cream Stripes", "split", #""Pink", "Cream""#,
                ##""#CF7596", "#F4E7CE""##, from: #""product""#),
        ]
        let data = Data("[\(json.joined(separator: ","))]".utf8)
        return (try? JSONDecoder.cubby().decode([Sample].self, from: data)) ?? []
    }()

    private var samples: ArraySlice<Sample> {
        config.worstCase ? Self.samples[...] : Self.samples.dropLast()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ForEach(samples) { sample in
                HStack(spacing: CubbyTokens.Space.lg) {
                    ColorLabel(sample.color)
                        .font(.subheadline)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    ColorLabel(sample.color, size: .small)
                        .font(.caption)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                ForEach(samples) { ColorSwatch($0.color, size: .large) }
            }
            Text("Tile · dot · large")
                .font(.caption2)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

private struct NativeCountBadgeSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        WellInset {
            row("Pantry products", count: config.worstCase ? 1_428_900 : 184)
            row("Active recipes", count: config.worstCase ? 48_320 : 42)
            row("Pending imports", count: 0)
        }
    }

    private func row(_ title: String, count: Int) -> some View {
        HStack {
            Text(title).font(.subheadline)
            Spacer()
            BadgeCount(count: count)
        }
    }
}
