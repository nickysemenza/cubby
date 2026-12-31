import CubbyDesignSystem
import CubbyKitCore
import SwiftUI

/// Layer 5 — Machinery specimens (`DataQualityInspectorRail`, `CameraCaptureTrayView`).
enum KitchenSinkMachinerySection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "dataQualityInspectorRail",
            layer: .machinery,
            title: "DataQualityInspectorRail",
            files: ["Machinery/DataQualityInspectorRail.swift"],
            summary:
                "Validation rail combining quality score meter, quiet Suggested proposals, gap cards, provenance well, and dossier CTA."
        ) { DataQualityInspectorRailSpecimen(config: $0) },
        .rendered(
            "cameraCaptureTray",
            layer: .machinery,
            title: "CameraCaptureTrayView",
            files: ["Machinery/CameraCaptureTrayView.swift"],
            summary:
                "Capture tag chips, burst thumbnail strip, shutter control, and Review N → pill over a translucent tray."
        ) { CameraCaptureTraySpecimen(config: $0) },
        .rendered(
            "iridescentProposalFrame",
            layer: .machinery,
            title: "IridescentProposalFrame",
            files: ["Machinery/IridescentProposalFrame.swift"],
            summary:
                "Quiet proposalSurface + 1pt proposalBorder frame with optional Suggested pill for unconfirmed proposals."
        ) { IridescentProposalFrameSpecimen(config: $0) },
    ]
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
                    ScoreSegment(id: "passed", label: "5 checks", state: .pass, weight: 5, checkCount: 5),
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

private struct IridescentProposalFrameSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            IridescentProposalFrame(active: true, showLabel: true) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(
                        config.worstCase
                            ? "Suggested category allocation for synthetic household supply order"
                            : "Household supplies"
                    )
                    .font(.subheadline.weight(.medium))
                    Text(
                        "Unconfirmed proposal framed with proposalSurface, proposalBorder, and Suggested pill."
                    )
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            IridescentProposalFrame(active: false) {
                Text("Confirmed or dismissed state renders as a plain sheet.")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .padding(CubbyTokens.Space.md)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: config.worstCase ? .infinity : 420)
    }
}
