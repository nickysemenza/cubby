import CoreGraphics
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// The shared photo treatment for the import workbench. The grid preview is available
/// immediately, while the selected image is decoded to a bounded hero size in a cancellable task.
/// Keeping the viewer here means route selection and creation never lose the photo context.
struct PhotoImportHero: View {
    let items: [PhotoSelectionItem]
    @State private var internalFocusedID = ""
    @State private var showingFullScreen = false

    init(items: [PhotoSelectionItem]) { self.items = items }

    private var focusedID: String {
        internalFocusedID.isEmpty ? items.first?.id ?? "" : internalFocusedID
    }

    private var focusedItem: PhotoSelectionItem? {
        items.first(where: { $0.id == focusedID }) ?? items.first
    }

    private let thumbnailSize: CGFloat = 48

    var body: some View {
        if let focusedItem {
            VStack(spacing: CubbyTokens.Space.sm) {
                heroButton(for: focusedItem)
                if items.count > 1 { filmstrip(focused: focusedItem) }
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .background(.bar)
            .photoImportViewer(
                isPresented: $showingFullScreen,
                items: items,
                initialID: focusedItem.id
            )
        }
    }

    private func heroButton(for item: PhotoSelectionItem) -> some View {
        Button {
            showingFullScreen = true
        } label: {
            PhotoImportProgressiveImage(item: item, maxPixelSize: 1_800)
                .frame(maxWidth: .infinity)
                .containerRelativeFrame(.vertical) { length, _ in
                    min(120, length * 0.14)
                }
                .background(.quaternary)
                .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous))
                .overlay(alignment: .bottomTrailing) {
                    Image(.maximize)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(CubbyTokens.Space.xs)
                        .background(.black.opacity(0.6), in: Circle())
                        .padding(CubbyTokens.Space.sm)
                        .accessibilityHidden(true)
                }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Photo preview")
        .accessibilityHint("Opens a full-screen photo viewer")
        .accessibilityIdentifier("photos.import.hero")
    }

    private func filmstrip(focused: PhotoSelectionItem) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: CubbyTokens.Space.sm) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    PhotoImportFilmstripThumb(
                        item: item,
                        position: index + 1,
                        size: thumbnailSize,
                        isFocused: item.id == focused.id,
                        onFocus: { internalFocusedID = item.id })
                }
            }
            .padding(.horizontal, CubbyTokens.Space.lg)
            .padding(.vertical, CubbyTokens.Space.xs)
        }
        .frame(minHeight: 72)
    }
}

/// One preview-navigation cell; assignment selection belongs to the review rows.
private struct PhotoImportFilmstripThumb: View {
    let item: PhotoSelectionItem
    let position: Int
    let size: CGFloat
    let isFocused: Bool
    let onFocus: () -> Void

    var body: some View {
        Button(action: onFocus) {
            PhotoImportProgressiveImage(item: item, maxPixelSize: 220, loadsImmediately: false)
                .frame(width: size, height: size)
                .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                        .stroke(isFocused ? Color.accentColor : .clear, lineWidth: 3)
                }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("View photo \(position)")
        .accessibilityValue(isFocused ? "Focused" : "")
        .accessibilityHint("Changes the preview")
        .accessibilityIdentifier("photos.import.filmstrip.\(item.id)")
    }

}

struct PhotoImportProgressiveImage: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let item: PhotoSelectionItem
    let maxPixelSize: Int
    let loadsImmediately: Bool
    let fullResolution: Bool
    let accessibilityLabelText: String?
    @State private var image: CGImage?
    @State private var failed = false
    @State private var zoomScale = 1.0
    @State private var magnificationStart = 1.0

    init(
        item: PhotoSelectionItem, maxPixelSize: Int, loadsImmediately: Bool = true,
        fullResolution: Bool = false, accessibilityLabel: String? = nil
    ) {
        self.item = item
        self.maxPixelSize = maxPixelSize
        self.loadsImmediately = loadsImmediately
        self.fullResolution = fullResolution
        self.accessibilityLabelText = accessibilityLabel
    }

    var body: some View {
        ZStack {
            Image(decorative: image ?? item.preview, scale: 1)
                .resizable()
                .scaledToFit()
                .scaleEffect(zoomScale)
                .accessibilityHidden(true)
            if loadsImmediately, image == nil, !failed {
                LoadingIndicator.spinner(label: "Loading full-resolution photo", controlSize: .regular)
                    .tint(.white)
            } else if failed {
                Label("Preview unavailable", icon: .brokenImage)
                    .font(.caption)
                    .foregroundStyle(.white)
                    .padding(CubbyTokens.Space.sm)
                    .background(.black.opacity(0.65), in: Capsule())
            }
        }
        .task(id: "\(item.id)-\(maxPixelSize)-\(fullResolution)") {
            guard loadsImmediately else { return }
            // The task id changes with the item. Reset here as well as in
            // `onChange` so task/onChange scheduling can never preserve the
            // previous item's pixels or skip the replacement decode.
            image = nil
            failed = false
            do {
                let file = try await item.materialize()
                let decoded: CGImage
                if fullResolution {
                    decoded = try await FullResolutionDecodeQueue.shared.decode(file)
                } else {
                    let task = Task.detached(priority: .userInitiated) {
                        try file.thumbnail(maxPixelSize: maxPixelSize)
                    }
                    decoded = try await withTaskCancellationHandler {
                        try await task.value
                    } onCancel: {
                        task.cancel()
                    }
                }
                guard !Task.isCancelled else { return }
                image = decoded
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                failed = true
                Diagnostics.report(error, context: "photos.import.hero")
            }
        }
        .onChange(of: item.id) { _, _ in
            // A reused view can receive a new selection without being recreated. Do not let
            // the previous item's decoded pixels, error, or zoom leak into the new photo.
            image = nil
            failed = false
            zoomScale = 1
            magnificationStart = 1
        }
        .modifier(
            PhotoImportZoomAndAccessibility(
                fullResolution: fullResolution,
                accessibilityLabel: accessibilityLabelText,
                reduceMotion: reduceMotion,
                zoomScale: $zoomScale,
                magnificationStart: $magnificationStart
            )
        )
        .id(item.id)
    }
}

private struct PhotoImportZoomAndAccessibility: ViewModifier {
    let fullResolution: Bool
    let accessibilityLabel: String?
    let reduceMotion: Bool
    @Binding var zoomScale: Double
    @Binding var magnificationStart: Double

    func body(content: Content) -> some View {
        if fullResolution {
            content
                .accessibilityLabel(accessibilityLabel ?? "Photo preview")
                .accessibilityHint(
                    "Pinch, double tap, or use the Zoom action to zoom. Swipe or use the navigation buttons to inspect other photos."
                )
                .simultaneousGesture(
                    MagnifyGesture()
                        .onChanged { value in
                            zoomScale = min(4, max(1, magnificationStart * value.magnification))
                        }
                        .onEnded { _ in magnificationStart = zoomScale }
                )
                .onTapGesture(count: 2) {
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
                        zoomScale = zoomScale > 1.01 ? 1 : 2
                        magnificationStart = zoomScale
                    }
                }
                // Pinch and double-tap are gesture-only; the full-resolution viewer also zooms by action.
                .accessibilityActions {
                    Button(zoomScale > 1.01 ? "Zoom out" : "Zoom in") {
                        zoomScale = zoomScale > 1.01 ? 1 : 2
                        magnificationStart = zoomScale
                    }
                }
        } else {
            content
        }
    }
}

/// Full-size decodes can each retain hundreds of megabytes. A canceled swipe waits for the
/// current synchronous decode to finish, then drops its queued work before starting another.
private actor FullResolutionDecodeQueue {
    static let shared = FullResolutionDecodeQueue()
    private var current: (id: UUID, task: Task<CGImage, Error>)?

    func decode(_ file: PhotoFile) async throws -> CGImage {
        while let active = current {
            _ = try? await active.task.value
            try Task.checkCancellation()
            if current?.id == active.id { await Task.yield() }
        }
        let id = UUID()
        let job = Task.detached(priority: .userInitiated) {
            try Task.checkCancellation()
            return try file.decodeFullResolution()
        }
        current = (id, job)
        defer { if current?.id == id { current = nil } }
        return try await withTaskCancellationHandler {
            try await job.value
        } onCancel: {
            job.cancel()
        }
    }
}

private struct PhotoImportFullScreenViewer: View {
    let items: [PhotoSelectionItem]
    @Environment(\.dismiss) private var dismiss
    @State private var selection: String

    init(items: [PhotoSelectionItem], initialID: String) {
        self.items = items
        // Presented via `isPresented:` (sheet/fullScreenCover), not `item:` — the whole subtree
        // is torn down and rebuilt fresh each presentation, so this can't carry a stale
        // `initialID` the way an `item:`-keyed sheet can.
        _selection = State(initialValue: initialID)  // state-init-ok
    }

    var body: some View {
        #if os(macOS)
            NavigationStack {
                VStack(spacing: CubbyTokens.Space.md) {
                    if let item = items.first(where: { $0.id == selection }) ?? items.first {
                        PhotoImportProgressiveImage(
                            item: item, maxPixelSize: 1_800, fullResolution: true
                        )
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .padding(CubbyTokens.Space.md)
                    }
                    HStack {
                        Button("Previous", systemImage: CubbyIcon.chevronLeft.systemName) {
                            moveSelection(by: -1)
                        }
                        .disabled(selectedIndex == 0)
                        Spacer()
                        Text(title)
                        Spacer()
                        Button("Next", systemImage: CubbyIcon.chevronRight.systemName) {
                            moveSelection(by: 1)
                        }
                        .disabled(selectedIndex >= items.count - 1)
                    }
                    .padding(CubbyTokens.Space.md)
                }
                .background(.black)
                .navigationTitle(title)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { dismiss() }
                            .keyboardShortcut(.cancelAction)
                    }
                }
            }
            .frame(minWidth: 720, minHeight: 620)
            .darkChromeOverMedia()
        #else
            NavigationStack {
                TabView(selection: $selection) {
                    ForEach(items) { item in
                        let position = items.firstIndex(where: { $0.id == item.id }).map { $0 + 1 } ?? 0
                        PhotoImportProgressiveImage(
                            item: item, maxPixelSize: 1_800, fullResolution: true,
                            accessibilityLabel: "Photo \(position) of \(items.count)"
                        )
                        .tag(item.id)
                        .padding(CubbyTokens.Space.md)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .automatic))
                .background(.black)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { dismiss() }
                            .keyboardShortcut(.cancelAction)
                    }
                }
            }
            .darkChromeOverMedia()
        #endif
    }

    private var selectedIndex: Int {
        items.firstIndex(where: { $0.id == selection }) ?? 0
    }

    private var title: String {
        "Photo \(selectedIndex + 1) of \(items.count)"
    }

    private func moveSelection(by offset: Int) {
        let index = min(max(selectedIndex + offset, 0), items.count - 1)
        guard items.indices.contains(index) else { return }
        selection = items[index].id
    }
}

extension View {
    @ViewBuilder
    func photoImportViewer(
        isPresented: Binding<Bool>, items: [PhotoSelectionItem], initialID: String
    ) -> some View {
        #if os(macOS)
            sheet(isPresented: isPresented) {
                PhotoImportFullScreenViewer(items: items, initialID: initialID)
            }
        #else
            fullScreenCover(isPresented: isPresented) {
                PhotoImportFullScreenViewer(items: items, initialID: initialID)
            }
        #endif
    }
}
