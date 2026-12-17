import CubbyDesignSystem
import CubbyKitCore
import SwiftUI

/// Layer 5 — Machinery specimens (`IridescentProposalModifier` quiet proposal edge, `ProvenanceChip` + `WhatIfSheet`,
/// `DataQualityInspectorRail`, `LifecycleStepperView`, `CameraCaptureTrayView`,
/// `StackedPhotoReviewDeckView`).
enum KitchenSinkMachinerySection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "iridescentProposal",
            layer: .machinery,
            title: "IridescentProposalModifier",
            files: ["Machinery/IridescentProposalModifier.swift"],
            summary:
                "Quiet static 1pt proposalBorder with a subtle proposalSurface tint, reserved for unconfirmed proposals; no animation, no rainbow."
        ) { IridescentProposalSpecimen(config: $0) },
        .rendered(
            "provenanceChip",
            layer: .machinery,
            title: "ProvenanceChip & WhatIfSheet",
            files: ["Machinery/ProvenanceChip.swift"],
            summary:
                "Inherited, Suggested, Direct, and Conflict chips opening the interactive WhatIfSheet cascade preview."
        ) { ProvenanceChipSpecimen(config: $0) },
        .rendered(
            "dataQualityInspectorRail",
            layer: .machinery,
            title: "DataQualityInspectorRail",
            files: ["Machinery/DataQualityInspectorRail.swift"],
            summary:
                "Validation rail combining quality score meter, quiet Suggested proposals, gap cards, provenance well, and dossier CTA."
        ) { DataQualityInspectorRailSpecimen(config: $0) },
        .rendered(
            "lifecycleStepper",
            layer: .machinery,
            title: "LifecycleStepperView",
            files: ["Machinery/LifecycleStepperView.swift"],
            summary:
                "Horizontal (and AX-stacked) milestone stepper showing done, current, finished, and failed lifecycle states."
        ) { LifecycleStepperSpecimen(config: $0) },
        .rendered(
            "cameraCaptureTray",
            layer: .machinery,
            title: "CameraCaptureTrayView",
            files: ["Machinery/CameraCaptureTrayView.swift"],
            summary:
                "Capture tag chips, burst thumbnail strip, shutter control, and Review N → pill over a translucent tray."
        ) { CameraCaptureTraySpecimen(config: $0) },
        .rendered(
            "stackedPhotoReviewDeck",
            layer: .machinery,
            title: "StackedPhotoReviewDeckView",
            files: ["Machinery/StackedPhotoReviewDeckView.swift"],
            summary:
                "Swipeable 3D photo review deck with Keep/Skip/Edit, Undo, flagged card exclusion, and Accept all N clean."
        ) { StackedPhotoReviewDeckSpecimen(config: $0) },
        .nonVisual(
            "reviewDeckLedger",
            layer: .machinery,
            title: "ReviewDeckLedger",
            files: ["Machinery/ReviewDeckLedger.swift"],
            reason:
                "Pure value-type state machine backing StackedPhotoReviewDeckView; exercised live inside the review deck specimen and ReviewDeckLedgerTests."
        ),
    ]
}

private struct IridescentProposalSpecimen: View {
    let config: KitchenSinkConfig
    @State private var isUnconfirmed = true

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                if isUnconfirmed {
                    Text("Suggested").cubbyEyebrow()
                }
                Text(isUnconfirmed ? "Proposed storage location" : "Confirmed storage location")
                    .font(.cubbyTitle)
                Text(
                    config.worstCase
                        ? "Move “Whole-Grain Rolled Oats (2.2 kg)” to Pantry Shelf B-14 based on 4 prior receipts."
                        : "Place Olive Oil on Pantry Shelf B."
                )
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
                .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: CubbyTokens.Space.sm) {
                    CubbyButton(
                        isUnconfirmed ? "Confirm proposal" : "Reset to unconfirmed",
                        icon: isUnconfirmed ? .check : .reset,
                        role: isUnconfirmed ? .primary : .secondary
                    ) {
                        withAnimation(.snappy(duration: 0.2)) {
                            isUnconfirmed.toggle()
                        }
                    }
                    ActionChip(outcome: .change, text: "Set location")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(CubbyTokens.Space.md)
            .sunroomSurface(.sheet, fill: isUnconfirmed ? CubbyTokens.proposalSurface : CubbyTokens.surface)
            .iridescentProposal(isUnconfirmed)

            Text("The quiet proposal edge and tint stay still and disappear upon confirmation.")
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

private struct ProvenanceChipSpecimen: View {
    let config: KitchenSinkConfig
    @State private var showingSheet = false
    @State private var lastAction: String?

    private func explanation(for provenance: Provenance) -> ProvenanceExplanation {
        ProvenanceExplanation(
            field: config.worstCase ? "Effective storage location & restock zone" : "Storage location",
            value: config.worstCase ? "Pantry Shelf B-14 · Dry Goods Upper Zone" : "Pantry Shelf B",
            provenance: provenance,
            chain: [
                ProvenanceStep(
                    id: "step-1",
                    title: "Category default: Pantry oils & vinegars",
                    detail: "Inherited by 18 products in category",
                    evidence: "CAT-3M9K"
                ),
                ProvenanceStep(
                    id: "step-2",
                    title: "Receipt extraction suggestion",
                    detail: "Parsed from synthetic wholesale order email",
                    evidence: "EML-7F2A"
                ),
                ProvenanceStep(
                    id: "step-3",
                    title: "Shelf count verification",
                    detail: "Confirmed during weekly inventory walk",
                    evidence: "RUN-4X1P"
                ),
            ],
            cascadeCount: config.worstCase ? 142 : 18
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("Tap any chip to present WhatIfSheet").cubbyEyebrow()
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                ForEach(Provenance.allCases, id: \.self) { provenance in
                    ProvenanceChip(
                        explanation: explanation(for: provenance),
                        onOverrideItem: { lastAction = "Override item (\(provenance.label))" },
                        onUpdateRule: { lastAction = "Update rule (\(provenance.label))" }
                    )
                }
            }

            HStack(spacing: CubbyTokens.Space.sm) {
                CubbyButton("Open WhatIfSheet", icon: .branch, role: .secondary) {
                    showingSheet = true
                }
                if let lastAction {
                    Text(lastAction)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .sheet(isPresented: $showingSheet) {
                WhatIfSheet(
                    explanation: explanation(for: .inherited),
                    onOverrideItem: { lastAction = "Override item (sheet trigger)" },
                    onUpdateRule: { lastAction = "Update rule (sheet trigger)" }
                )
            }
        }
    }
}

private struct DataQualityInspectorRailSpecimen: View {
    let config: KitchenSinkConfig
    @State private var lastAction: String?

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            DataQualityInspectorRail(
                score: config.worstCase ? 42 : 86,
                statusLabel: config.worstCase ? "Needs data" : "Almost complete",
                gaps: [
                    InspectorGap(
                        id: "gap-1",
                        label: config.worstCase
                            ? "Missing canonical GTIN-14 barcode and vendor SKU issuer"
                            : "Missing barcode",
                        detail: "Scan the package label or enter its UPC."
                    ),
                    InspectorGap(
                        id: "gap-2",
                        label: "Unverified nutrition mapping",
                        detail: "Match to a USDA FoodData Central record."
                    ),
                ],
                segments: [
                    ScoreSegment(id: "passed", label: "5 checks", state: .pass, weight: 5),
                    ScoreSegment(id: "gap-1", label: "Barcode", state: .gap),
                    ScoreSegment(id: "gap-2", label: "Nutrition mapping", state: .gap),
                ],
                tally: "5 of 7",
                provenance: [
                    InspectorFact(label: "Source", value: "EML-7F2A", icon: .sources),
                    InspectorFact(label: "Updated", value: "2h ago", icon: .history),
                    InspectorFact(
                        label: "Score checks", value: config.worstCase ? "5 of 12" : "10 of 12",
                        icon: .verified),
                ],
                isLoading: false,
                error: config.worstCase ? "Last enrichment check timed out (HTTP 504)." : nil,
                onOpenDossier: { lastAction = "Opened Dossier" }
            ) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    MonogramTile(title: "Olive Oil", domain: .pantry, size: 32)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(config.worstCase ? "Organic Single-Estate Olive Oil (750 mL)" : "Olive Oil")
                            .font(.cubbyTitle)
                        Text("PRD-4K7M")
                            .font(.cubbyCode)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
            .frame(maxWidth: 380)
            .frame(height: 520)
            .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                    .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
            )

            if let lastAction {
                Text("Rail action: \(lastAction)")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }
}

private struct LifecycleStepperSpecimen: View {
    let config: KitchenSinkConfig
    private let purchaseSteps = ["Ordered", "Shipped", "Delivered", "Stocked", "Reconciled"]
    private let productSteps = ["Identified", "Priced", "Stocked", "Nutrition", "Verified"]

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Purchase — In progress (step 3 of 5)").cubbyEyebrow()
                LifecycleStepperView(steps: purchaseSteps, current: 2)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Purchase — Failed at reconciliation").cubbyEyebrow()
                LifecycleStepperView(steps: purchaseSteps, current: 4, failed: true)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Product — Finished").cubbyEyebrow()
                LifecycleStepperView(
                    steps: config.worstCase
                        ? [
                            "Identified & Tagged", "Price Verified", "Shelf Stocked", "Nutrition Linked",
                            "Audit Complete",
                        ]
                        : productSteps,
                    current: 4,
                    finished: true
                )
            }
        }
    }
}

private struct CameraCaptureTraySpecimen: View {
    let config: KitchenSinkConfig
    @State private var tag: CaptureTag = .pantry
    @State private var shots: [CaptureTrayShot] = [
        CaptureTrayShot(id: "shot-1", preview: KitchenSinkFixtures.samplePhotoOlive, tag: .pantry),
        CaptureTrayShot(id: "shot-2", preview: KitchenSinkFixtures.samplePhotoTerracotta, tag: .receipt),
    ]
    @State private var reviewNote: String?

    private static let palette: [CGImage] = [
        KitchenSinkFixtures.samplePhotoOlive,
        KitchenSinkFixtures.samplePhotoTerracotta,
        KitchenSinkFixtures.samplePhotoPlum,
        KitchenSinkFixtures.samplePhotoTeal,
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            CameraCaptureTrayView(
                tag: $tag,
                shots: shots,
                isCapturing: false,
                showsShutter: true,
                onShutter: {
                    let index = shots.count
                    let preview = Self.palette[index % Self.palette.count]
                    shots.append(CaptureTrayShot(id: "shot-\(index + 1)", preview: preview, tag: tag))
                    reviewNote = "Captured synthetic \(tag.title.lowercased()) frame #\(index + 1)."
                },
                onReview: {
                    reviewNote = "Review tapped with \(shots.count) captured photos."
                }
            )
            .frame(maxWidth: config.worstCase ? .infinity : 460)

            HStack(spacing: CubbyTokens.Space.sm) {
                if shots.count > 2 {
                    CubbyButton("Reset burst", role: .quiet) {
                        shots = Array(shots.prefix(2))
                        reviewNote = nil
                    }
                }
                if let reviewNote {
                    Text(reviewNote)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        }
    }
}

private struct StackedPhotoReviewDeckSpecimen: View {
    let config: KitchenSinkConfig
    @State private var cards: [ReviewDeckCard] = Self.initialCards(worstCase: false)
    @State private var ledger: ReviewDeckLedger = ReviewDeckLedger(cards: Self.initialCards(worstCase: false))
    @State private var statusMessage: String?

    private static func initialCards(worstCase: Bool) -> [ReviewDeckCard] {
        [
            ReviewDeckCard(
                id: "card-1",
                preview: KitchenSinkFixtures.samplePhotoOlive,
                title: worstCase
                    ? "Organic Extra-Virgin Olive Oil 750 mL — Pantry Shelf B-14" : "Olive Oil 750 mL",
                subtitle: "Matched to Pantry · 96% confidence",
                tag: .pantry
            ),
            ReviewDeckCard(
                id: "card-2",
                preview: KitchenSinkFixtures.samplePhotoTerracotta,
                title: worstCase ? "Corner Market Produce & Dry Goods Receipt #49182" : "Market Receipt",
                subtitle: "Possible duplicate of PUR-7Q2M",
                tag: .receipt,
                needsReview: true,
                reviewReason: worstCase ? "Duplicate receipt conflict" : "Conflict"
            ),
            ReviewDeckCard(
                id: "card-3",
                preview: KitchenSinkFixtures.samplePhotoPlum,
                title: "Linen Apron",
                subtitle: "Wardrobe · Kitchen closet",
                tag: .wardrobe
            ),
            ReviewDeckCard(
                id: "card-4",
                preview: KitchenSinkFixtures.samplePhotoTeal,
                title: "Spice Jar Label",
                subtitle: "Smoked paprika · Shelf A",
                tag: .label
            ),
        ]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            StackedPhotoReviewDeckView(
                cards: cards,
                ledger: $ledger,
                onEdit: { card in
                    statusMessage = "Sent “\(card.title)” to individual edit."
                },
                onAcceptClean: { clean in
                    statusMessage = "Accepted \(clean.count) clean photos."
                }
            )
            .frame(maxWidth: 420)
            .sunroomSurface(.tray)

            HStack(spacing: CubbyTokens.Space.sm) {
                CubbyButton("Reset deck", icon: .reset, role: .quiet) {
                    let fresh = Self.initialCards(worstCase: config.worstCase)
                    cards = fresh
                    ledger = ReviewDeckLedger(cards: fresh)
                    statusMessage = nil
                }
                if let statusMessage {
                    Text(statusMessage)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        }
        .onChange(of: config.worstCase) { _, worstCase in
            let fresh = Self.initialCards(worstCase: worstCase)
            cards = fresh
            ledger = ReviewDeckLedger(cards: fresh)
        }
    }
}
