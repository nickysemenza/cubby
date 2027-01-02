import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import Photos
import SwiftUI

/// Which photo the full-screen preview opened on; the preview pages through the grid's order.
struct PhotoPreviewTarget: Identifiable, Equatable {
    let id: String
}

struct PhotoPickerInspectionSheet: View {
    let id: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            PhotoPreviewInspection(id: id)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Done") { dismiss() }
                    }
                }
        }
        .nativeSheet(.preview)
    }
}

/// Full-screen, swipeable photo preview over the grid's current order. Select reflects the
/// photo's real selection state, owners show by name (never by record code) and open their
/// record, and match diagnostics sit behind a developer-only toolbar menu.
struct PhotoPickerPreview: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.developerOverlays) private var developerOverlays
    let ids: [String]
    let model: PhotoPickerModel
    let allowsSelection: Bool
    let onOpenRecord: (String) -> Void
    @State private var current: String?
    @State private var inspecting: String?

    init(
        start: String, ids: [String], model: PhotoPickerModel, allowsSelection: Bool = true,
        onOpenRecord: @escaping (String) -> Void
    ) {
        self.ids = ids.contains(start) ? ids : [start]
        self.model = model
        self.allowsSelection = allowsSelection
        self.onOpenRecord = onOpenRecord
        _current = State(initialValue: start)
    }

    var body: some View {
        NavigationStack {
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    ForEach(ids, id: \.self) { id in
                        PhotoPreviewPage(id: id)
                            .containerRelativeFrame([.horizontal, .vertical])
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: $current)
            .scrollIndicators(.hidden)
            .background(.black)
            .safeAreaInset(edge: .bottom) {
                if let current {
                    PhotoPreviewCaption(
                        id: current, targetShortcode: model.mode.attachTarget?.shortcode,
                        onOpenRecord: openRecord)
                }
            }
            .navigationTitle(title)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                .toolbarBackground(.visible, for: .navigationBar)
            #endif
            .toolbar { toolbar }
            .navigationDestination(item: $inspecting) { id in
                PhotoPreviewInspection(id: id)
                    .restorePresentationColorScheme()
            }
        }
        .darkChromeOverMedia()
    }

    private var title: String {
        guard let current, let date = appModel.photoLibrary.asset(for: current)?.creationDate else {
            return "Photo"
        }
        return DatePresentation.absolute(date)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("Close") { dismiss() }
                .accessibilityIdentifier("photos.preview.close")
        }
        if allowsSelection, let current {
            ToolbarItem(placement: .confirmationAction) {
                let selected = model.isSelected(current)
                Button(selected ? "Deselect" : "Select") {
                    if model.mode.commitsOnTap {
                        // A single-photo attach or select delivers exactly as a grid tap does.
                        dismiss()
                        model.actions.onTap(current)
                    } else {
                        model.toggle(current)
                    }
                }
                .accessibilityIdentifier("photos.preview.select")
            }
        }
        if developerOverlays, let current {
            ToolbarItem(placement: .primaryAction) {
                Menu("Developer", systemImage: CubbyIcon.debug.systemName) {
                    Button("Inspect match", systemImage: CubbyIcon.evidence.systemName) {
                        inspecting = current
                    }
                }
            }
        }
    }

    private func openRecord(_ shortcode: String) {
        dismiss()
        onOpenRecord(shortcode)
    }
}

/// One page: the photo at screen size, from iCloud when needed.
private struct PhotoPreviewPage: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.displayScale) private var displayScale
    let id: String
    @State private var image: CGImage?
    @State private var failure: String?

    var body: some View {
        GeometryReader { proxy in
            Group {
                if let image {
                    Image(decorative: image, scale: 1).resizable().scaledToFit()
                } else if let failure {
                    Text(failure).font(.callout).foregroundStyle(.white.opacity(0.8)).padding(
                        CubbyTokens.Space.md)
                } else {
                    LoadingIndicator.spinner(label: "Loading photo", controlSize: .regular).tint(.white)
                }
            }
            .frame(width: proxy.size.width, height: proxy.size.height)
            .task(id: id) {
                guard !Task.isCancelled else { return }
                image = nil
                failure = nil
                let library = appModel.photoLibrary
                guard let asset = library.asset(for: id) else {
                    failure = "This photo is no longer available."
                    return
                }
                let side = max(proxy.size.width, proxy.size.height) * displayScale
                do {
                    let frame = try await PhotoLibraryIO.shared.previewImage(
                        for: asset, targetPixelSize: CGSize(width: side, height: side))
                    try Task.checkCancellation()
                    image = frame
                } catch is CancellationError {
                } catch {
                    guard !Task.isCancelled else { return }
                    failure = error.userMessage
                }
            }
        }
        .accessibilityLabel("Photo")
    }
}

/// The match line under the photo: owners by name, each opening its record.
private struct PhotoPreviewCaption: View {
    @Environment(AppModel.self) private var appModel
    let id: String
    let targetShortcode: String?
    let onOpenRecord: (String) -> Void

    var body: some View {
        let owners = appModel.photoMatches.owners(for: id)
        let state = appModel.photoMatches.cellStateBox(for: id).state
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let targetShortcode {
                let matches = Set(owners.direct + owners.possible).sorted { $0.shortcode < $1.shortcode }
                if matches.isEmpty {
                    Text(state.matchState == .strong ? "Possible Cubby match" : state.accessibilityStatus)
                        .font(.subheadline).foregroundStyle(.secondary)
                } else {
                    ownerRow(
                        "Possible match on this record", matches.filter { $0.shortcode == targetShortcode })
                    ownerRow("Possible matches elsewhere", matches.filter { $0.shortcode != targetShortcode })
                }
            } else if owners.direct.isEmpty && owners.possible.isEmpty {
                Text(state.accessibilityStatus).font(.subheadline).foregroundStyle(.secondary)
            } else {
                ownerRow("In Cubby", owners.direct)
                ownerRow("Possibly", owners.possible)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .background(.bar)
    }

    @ViewBuilder private func ownerRow(_ heading: String, _ owners: [PhotoMatchOwner]) -> some View {
        if !owners.isEmpty {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Text(heading).font(.caption).foregroundStyle(.secondary)
                    ForEach(owners, id: \.shortcode) { ownerButton($0) }
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(heading).font(.caption).foregroundStyle(.secondary)
                    ForEach(owners, id: \.shortcode) { ownerButton($0) }
                }
            }
        }
    }

    private func ownerButton(_ owner: PhotoMatchOwner) -> some View {
        let icon =
            EntityCatalog.descriptor(forShortcode: owner.shortcode).map { entitySymbol(for: $0.key) } ?? .open
        return Button {
            onOpenRecord(owner.shortcode)
        } label: {
            Label(owner.label, icon: icon)
                .frame(minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.bordered)
        #if os(macOS)
            .controlSize(.small)
        #endif
        .accessibilityHint("Opens this \(owner.kindName)")
    }
}

/// Developer diagnostics for one photo's match, pushed from the preview's Developer menu.
struct PhotoPreviewInspection: View {
    @Environment(AppModel.self) private var appModel
    let id: String
    @State private var inspection = PhotoMatchInspectionModel()

    var body: some View {
        List {
            if let asset = appModel.photoLibrary.asset(for: id) {
                PhotoMatchInspectionView(model: inspection) {
                    inspection.inspect(
                        asset: asset, matches: appModel.photoMatches,
                        analysisStore: appModel.photoAnalysisStore, client: appModel.client)
                }
            }
        }
        .navigationTitle("Match diagnostics")
        .onDisappear { inspection.cancel() }
    }
}
