import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The status and prompt at the top of a Needs You question.
public struct NeedsYouQuestionHeader<Prompt: View>: View {
    private let question: NeedsYouQuestionWire
    private let prompt: Prompt

    public init(
        question: NeedsYouQuestionWire,
        @ViewBuilder prompt: (Text) -> Prompt
    ) {
        self.question = question
        self.prompt = prompt(
            Text(question.prompt ?? "Needs your answer")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(CubbyTokens.foreground)
        )
    }

    public var body: some View {
        Group {
            if question.isAlert || question.missingFact != nil {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    if question.isAlert {
                        StatusPill(text: SharedCopy.NeedsYou.alert, tone: .signal)
                        if let anomaly = question.anomaly {
                            StatusPill(text: anomaly.codeLabel, tone: .urgency, symbol: .warning)
                                .symbolVariant(.fill)
                        }
                    } else {
                        StatusPill(text: SharedCopy.NeedsYou.missingFact, tone: .neutral)
                    }
                }
            }
            prompt
        }
    }
}

/// What a missing fact is worth, what it unblocks, and who can supply it.
public struct NeedsYouMissingFactDetail: View {
    private let fact: NeedsYouMissingFact

    public init(fact: NeedsYouMissingFact) {
        self.fact = fact
    }

    public var body: some View {
        Text(detailLine)
            .font(.caption)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
    }

    private var detailLine: String {
        var parts: [String] = []
        if fact.materialityMinor > 0 {
            parts.append(ValueFormat.currency(Double(fact.materialityMinor) / 100))
        }
        if fact.unblocksCount > 0 {
            parts.append(
                fact.unblocksCount == 1
                    ? SharedCopy.NeedsYou.unblocksOne
                    : SharedCopy.NeedsYou.unblocksMany(count: ValueFormat.count(fact.unblocksCount)))
        }
        parts.append(SharedCopy.NeedsYou.fromSupplier(supplier: fact.supplierLabel))
        return parts.joined(separator: " · ")
    }
}
