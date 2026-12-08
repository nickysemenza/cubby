import SwiftUI

/// Where a value came from, as an inline symbol beside the value: Inherited
/// (`arrow.turn.down.right`), Suggested (`circle.dashed`), Direct (`diamond.fill`), or Conflict
/// (`exclamationmark.triangle.fill`). The symbol is decoration; the word carries the meaning. Tapping opens the What-If sheet with the inheritance chain, the
/// source evidence, and what changing it would cascade to.
package enum Provenance: Hashable, CaseIterable {
    case inherited, aiSuggested, direct, conflict

    /// The SF Symbol drawn before the label.
    package var symbol: String {
        switch self {
        case .inherited: "arrow.turn.down.right"
        case .aiSuggested: "circle.dashed"
        case .direct: "diamond.fill"
        case .conflict: "exclamationmark.triangle.fill"
        }
    }

    package var label: String {
        switch self {
        case .inherited: "Inherited"
        case .aiSuggested: "Suggested"
        case .direct: "Direct"
        case .conflict: "Conflict"
        }
    }

    package var tint: Color {
        switch self {
        case .inherited: CubbyTokens.graphiteSecondary
        case .aiSuggested: CubbyTokens.info
        case .direct: CubbyTokens.positive
        case .conflict: CubbyTokens.warningInk
        }
    }
}

/// One step in a value's inheritance chain, newest first.
package struct ProvenanceStep: Identifiable, Hashable {
    package let id: String
    package let title: String
    package var detail: String? = nil
    /// The source evidence shortcode (`EML-…`, `RUN-…`), drawn as a code, never a raw link.
    package var evidence: String? = nil

    package init(id: String, title: String, detail: String? = nil, evidence: String? = nil) {
        self.id = id
        self.title = title
        self.detail = detail
        self.evidence = evidence
    }
}

/// The What-If explanation for one value.
package struct ProvenanceExplanation: Hashable {
    package let field: String
    package let value: String
    package let provenance: Provenance
    package var chain: [ProvenanceStep] = []
    /// How many other records the rule would change, when the server says.
    package var cascadeCount: Int? = nil

    package init(
        field: String, value: String, provenance: Provenance, chain: [ProvenanceStep] = [],
        cascadeCount: Int? = nil
    ) {
        self.field = field
        self.value = value
        self.provenance = provenance
        self.chain = chain
        self.cascadeCount = cascadeCount
    }
}

package struct ProvenanceChip: View {
    package let explanation: ProvenanceExplanation
    /// Applies the value to this record only; nil hides the choice.
    package var onOverrideItem: (() -> Void)? = nil
    /// Changes the rule the value inherits from; nil hides the choice.
    package var onUpdateRule: (() -> Void)? = nil

    package init(
        explanation: ProvenanceExplanation, onOverrideItem: (() -> Void)? = nil,
        onUpdateRule: (() -> Void)? = nil
    ) {
        self.explanation = explanation
        self.onOverrideItem = onOverrideItem
        self.onUpdateRule = onUpdateRule
    }

    @State private var showingWhatIf = false

    package var body: some View {
        Button {
            showingWhatIf = true
        } label: {
            HStack(spacing: 3) {
                Image(systemName: explanation.provenance.symbol)
                    .imageScale(.small)
                    .accessibilityHidden(true)
                Text(explanation.provenance.label)
            }
            .font(.caption2.weight(.semibold))
            .foregroundStyle(explanation.provenance.tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Capsule().fill(explanation.provenance.tint.opacity(0.1)))
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(explanation.provenance.label) value")
        .accessibilityHint("Shows where \(explanation.field) came from")
        .sheet(isPresented: $showingWhatIf) {
            WhatIfSheet(
                explanation: explanation, onOverrideItem: onOverrideItem, onUpdateRule: onUpdateRule)
        }
    }
}

/// The What-If sheet: the exact inheritance chain, its source evidence, and a cascade preview
/// that separates "Override this item only" from "Update rule".
package struct WhatIfSheet: View {
    package let explanation: ProvenanceExplanation
    package var onOverrideItem: (() -> Void)? = nil
    package var onUpdateRule: (() -> Void)? = nil

    package init(
        explanation: ProvenanceExplanation, onOverrideItem: (() -> Void)? = nil,
        onUpdateRule: (() -> Void)? = nil
    ) {
        self.explanation = explanation
        self.onOverrideItem = onOverrideItem
        self.onUpdateRule = onUpdateRule
    }

    @Environment(\.dismiss) private var dismiss

    package var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    SheetCard {
                        HStack(alignment: .firstTextBaseline) {
                            Text(explanation.field).cubbyEyebrow()
                            Spacer()
                            HStack(spacing: 3) {
                                Image(systemName: explanation.provenance.symbol)
                                    .imageScale(.small)
                                    .accessibilityHidden(true)
                                Text(explanation.provenance.label)
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(explanation.provenance.tint)
                        }
                        Text(explanation.value).font(.cubbyHeadline).monospacedDigit()
                    }
                    if !explanation.chain.isEmpty {
                        TrayContainer("Inheritance chain", symbol: "arrow.turn.down.right") {
                            ForEach(Array(explanation.chain.enumerated()), id: \.element.id) { index, step in
                                HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                                    Image(systemName: index == 0 ? "diamond.fill" : "arrow.turn.down.right")
                                        .font(.footnote.weight(.semibold))
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                        .frame(width: 16)
                                        .accessibilityHidden(true)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(step.title).font(.subheadline.weight(.medium))
                                        if let detail = step.detail {
                                            Text(detail).font(.caption).foregroundStyle(.secondary)
                                        }
                                        if let evidence = step.evidence {
                                            Text(evidence).font(.cubbyCode)
                                                .foregroundStyle(CubbyTokens.interaction)
                                        }
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(CubbyTokens.Space.sm)
                                .sunroomSurface(.sheet)
                                .accessibilityElement(children: .combine)
                            }
                        }
                    }
                    if onOverrideItem != nil || onUpdateRule != nil {
                        TrayContainer("If you change it", symbol: "arrow.triangle.branch") {
                            if let onOverrideItem {
                                CubbyButton("Override this item only", role: .secondary, fullWidth: true) {
                                    onOverrideItem()
                                    dismiss()
                                }
                            }
                            if let onUpdateRule {
                                CubbyButton(
                                    explanation.cascadeCount.map { "Update rule · \($0) records" }
                                        ?? "Update rule",
                                    role: .primary, fullWidth: true
                                ) {
                                    onUpdateRule()
                                    dismiss()
                                }
                            }
                        }
                    }
                }
                .padding(CubbyTokens.Space.md)
            }
            .background(CubbyTokens.canvas)
            .navigationTitle("What if")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
