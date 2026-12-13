import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

struct PhotoAnalysisDisclosure: View {
    @Bindable var manifest: PhotoImportManifest
    @State private var isExpanded = false

    init(manifest: PhotoImportManifest) {
        self.manifest = manifest
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let outcome {
                Text(outcome)
                    .font(.subheadline.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
            }
            logDisclosure
        }
    }

    private var logDisclosure: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            VStack(alignment: .leading, spacing: 10) {
                if manifest.analysisLog.isEmpty {
                    Text("Sorting details will appear here as Cubby checks the photos.")
                        .foregroundStyle(.secondary)
                } else {
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 10) {
                                ForEach(manifest.analysisLog) { entry in
                                    PhotoAnalysisLogRow(entry: entry)
                                        .id(entry.id)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .onAppear { scrollToLatest(proxy) }
                        .onChange(of: manifest.analysisLog.count) { _, _ in
                            scrollToLatest(proxy)
                        }
                    }
                    .frame(maxHeight: 220)
                    .accessibilityIdentifier("photos.analysis.log")
                }

                Divider()
                VStack(alignment: .leading, spacing: 4) {
                    Label("What’s in the photo", systemImage: "eye")
                    Label("Text in the photo", systemImage: "text.viewfinder")
                    Label("Matching Cubby records", systemImage: "magnifyingglass")
                    Label("Similar photos", systemImage: "point.3.connected.trianglepath.dotted")
                    Label("Capture date and details", systemImage: "calendar")
                    if let foundationModelSummary = manifest.foundationModelSummary {
                        Label(foundationModelSummary, systemImage: "apple.intelligence")
                    }
                    Text(
                        "Photo analysis runs on this device. Cubby searches your existing records for matches."
                    )
                    .foregroundStyle(.secondary)
                }
            }
            .padding(.top, 8)
        } label: {
            Text(manifest.items.count == 1 ? "How this photo was sorted" : "How these photos were sorted")
        }
        .font(.caption)
    }

    private var outcome: String? {
        switch manifest.analysisState {
        case .idle:
            nil
        case .running:
            "Checking photos…"
        case .complete:
            if manifest.items.count == 1, let source = manifest.suggestedSourceTypes.values.first {
                "Suggested type: \(EntityCatalog[source].plural)"
            } else if manifest.suggestedSourceTypes.isEmpty {
                "No photo types suggested. You can choose a destination."
            } else {
                "Suggested types for \(manifest.suggestedSourceTypes.count) of \(manifest.items.count) photos."
            }
        case .failed(let message):
            message
        }
    }

    private func scrollToLatest(_ proxy: ScrollViewProxy) {
        guard let latest = manifest.analysisLog.last else { return }
        proxy.scrollTo(latest.id, anchor: .bottom)
    }
}

private struct PhotoAnalysisLogRow: View {
    let entry: PhotoAnalysisLogEntry

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: symbol)
                .foregroundStyle(color)
                .frame(width: 16)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.title).fontWeight(.medium)
                Text(DatePresentation.timestamp(entry.timestamp).exact)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                if let detail = entry.detail {
                    Text(detail).foregroundStyle(.secondary).textSelection(.enabled)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var symbol: String {
        switch entry.kind {
        case .progress: "clock"
        case .decision: "checkmark.circle.fill"
        case .abstention: "questionmark.circle"
        case .fallback: "arrow.triangle.branch"
        case .error: "exclamationmark.triangle.fill"
        }
    }

    private var color: Color {
        switch entry.kind {
        case .progress: .secondary
        case .decision: .green
        case .abstention, .fallback: .orange
        case .error: CubbyTokens.destructive
        }
    }
}
