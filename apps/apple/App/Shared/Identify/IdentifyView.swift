import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhoto
import SwiftUI

/// Identify mode: ranks a still against the household's own product covers using on-device Vision
/// feature prints (`FeaturePrintIndex`). This is closed-set matching only — "which of MY products
/// is this" — never an open-world guess, so results are always shown as a raw distance, never a
/// percentage or "confidence". It never writes.
struct IdentifyModePanel: View {
    @Bindable var camera: CameraModel

    private var identify: IdentifyModel { camera.identify }
    private var usesCamera: Bool { LiveCamera.isSupported && !camera.usingLibrary }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                status
                if !usesCamera {
                    PhotoSourceButtons { image in
                        Task { await identify.identify(image) }
                    }
                    .disabled(!identify.canIdentify)
                }
                if LiveCamera.isSupported {
                    // The library sources bring their own camera, so the live one stops first.
                    Button(
                        camera.usingLibrary ? "Back to the camera" : "Choose a photo instead",
                        systemImage: camera.usingLibrary
                            ? CubbyIcon.camera.systemName : CubbyIcon.photos.systemName
                    ) {
                        camera.usingLibrary.toggle()
                    }
                    .buttonStyle(.borderless)
                    .tint(CubbyTokens.interaction)
                }
                if let error = camera.photoError {
                    Text(error)
                        .font(.cubbyLabel)
                        .foregroundStyle(CubbyTokens.destructive)
                        .fixedSize(horizontal: false, vertical: true)
                }
                IdentifyResultsSection(
                    matches: identify.candidates,
                    probe: identify.probe,
                    failure: failureMessage
                )
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.bottom, CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .cubbyScreen()
        .task { await identify.prepare() }
    }

    /// `phase` covers both the index build and the last ranking attempt, so a failure here might
    /// describe either — the results section shows it either way since it is the only place a
    /// failure is otherwise visible.
    private var failureMessage: String? {
        if case .failed(let message) = identify.phase { return message }
        return nil
    }

    private var status: some View {
        HStack(spacing: CubbyTokens.Space.md) {
            statusText
            if case .indexing = identify.phase {
                LoadingIndicator(label: "Indexing photos").controlSize(.small)
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            Button("Rebuild index") { Task { await identify.rebuild() } }
                .buttonStyle(.borderless)
                .disabled(identify.isIndexing)
        }
    }

    @ViewBuilder
    private var statusText: some View {
        switch identify.phase {
        case .idle:
            Text("Starting…")
                .font(.cubbyBody)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        case .indexing(let done, let total):
            Text(total == 0 ? "Loading product covers…" : "Indexing \(done) of \(total)")
                .font(.cubbyData)
                .foregroundStyle(CubbyTokens.foreground)
        case .ready(let count):
            Text("\(count) covers indexed")
                .font(.cubbyData)
                .foregroundStyle(CubbyTokens.foreground)
        case .failed:
            Text("Index unavailable")
                .font(.cubbyBody)
                .foregroundStyle(CubbyTokens.destructive)
        }
    }
}

/// The probe thumbnail and the ranked list, shared by the real screen and `#Preview`s so neither
/// needs a network round trip or a live `FeaturePrintIndex` to render.
///
/// This is closed-set matching — "which of MY products is this" — so the number shown is the raw
/// feature-print distance. It is never dressed up as a percentage or a confidence.
struct IdentifyResultsSection: View {
    let matches: [IdentificationCandidate]
    let probe: CGImage?
    var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            if let probe {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    Text("Probe").cubbyEyebrow()
                    Image(decorative: probe, scale: 1)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 88, height: 88)
                        .clipShape(
                            RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous)
                                .strokeBorder(
                                    CubbyTokens.hairline,
                                    lineWidth: CubbyTokens.hairlineWidth
                                )
                        )
                }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Matches").cubbyEyebrow()
                if let failure {
                    SheetCard {
                        Text("Couldn't identify this photo")
                            .font(.cubbyTitle)
                            .foregroundStyle(CubbyTokens.foreground)
                        DiagnosticMessage(message: failure)
                            .font(.cubbyBody)
                            .foregroundStyle(CubbyTokens.destructive)
                    }
                } else if matches.isEmpty {
                    SheetCard {
                        Text("No matches yet")
                            .font(.cubbyTitle)
                            .foregroundStyle(CubbyTokens.foreground)
                        Text(
                            "Take or choose a photo to rank it against your own product covers. Lower distance is closer."
                        )
                        .font(.cubbyBody)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                } else {
                    SheetCard(padding: 0, spacing: 0) {
                        ForEach(Array(matches.enumerated()), id: \.element.id) { position, match in
                            if position > 0 {
                                SheetCardDivider(inset: CubbyTokens.Space.md + RecordRowMetrics.thumbnail)
                            }
                            NavigationLink(value: Route.entityDetail(.product, id: match.productID.rawValue))
                            {
                                CandidateRow(match: match, best: position == 0)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
    }
}

private struct CandidateRow: View {
    let match: IdentificationCandidate
    let best: Bool

    var body: some View {
        CompactEntityRow(title: match.name, imageURL: match.imageURL, symbol: .item) {
            if best { Text("Best match") }
        } rail: {
            Text("Distance \(String(format: "%.3f", match.distance))")
                .monospacedDigit()
        } supplement: {
            EmptyView()
        }
        .padding(.horizontal, CubbyTokens.Space.md)
    }
}
