import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Nuke
import NukeUI
import SwiftUI

#if os(iOS)
    import UIKit
#endif

/// An image ready for presentation. Local selections deliberately have no Image-record link.
package struct PhotoAttachment: Identifiable {
    package enum Source { case local(CGImage), remote(URL) }
    package let id: String
    package let filename: String
    package let source: Source
    package var imageID: String? = nil
    package var status: String? = nil
    package var originalURL: URL? = nil
    package var transparentURL: URL? = nil
    package var isCover: Bool = false
    package var isBorrowed: Bool = false
    package var purpose: String? = nil
    package var imageSource: String? = nil
    package var ownerEntity: EntityKey? = nil
    package var ownerID: String? = nil
    package var ownerLabel: String? = nil
    package var capturedAt: String? = nil
    package var cameraLabel: String? = nil
    package var subjectEntity: EntityKey? = nil
    package var subjectID: String? = nil
    package var useOriginal: Bool = false

    package init(
        id: String,
        filename: String,
        source: Source,
        imageID: String? = nil,
        status: String? = nil,
        originalURL: URL? = nil,
        transparentURL: URL? = nil,
        isCover: Bool = false,
        isBorrowed: Bool = false,
        purpose: String? = nil,
        imageSource: String? = nil,
        ownerEntity: EntityKey? = nil,
        ownerID: String? = nil,
        ownerLabel: String? = nil,
        capturedAt: String? = nil,
        cameraLabel: String? = nil,
        subjectEntity: EntityKey? = nil,
        subjectID: String? = nil,
        useOriginal: Bool = false
    ) {
        self.id = id
        self.filename = filename
        self.source = source
        self.imageID = imageID
        self.status = status
        self.originalURL = originalURL
        self.transparentURL = transparentURL
        self.isCover = isCover
        self.isBorrowed = isBorrowed
        self.purpose = purpose
        self.imageSource = imageSource
        self.ownerEntity = ownerEntity
        self.ownerID = ownerID
        self.ownerLabel = ownerLabel
        self.capturedAt = capturedAt
        self.cameraLabel = cameraLabel
        self.subjectEntity = subjectEntity
        self.subjectID = subjectID
        self.useOriginal = useOriginal
    }

    package var hasBothRepresentations: Bool {
        originalURL != nil && transparentURL != nil
    }

    package var ownerRoute: Route? {
        guard let ownerEntity, let ownerID else { return nil }
        if let subjectEntity, let subjectID, ownerEntity == subjectEntity, ownerID == subjectID {
            return nil
        }
        return .entityDetail(ownerEntity, id: ownerID)
    }

    package var primaryMetadataLine: String {
        let who = isBorrowed ? (ownerLabel ?? ownerID ?? "Borrowed") : (ownerLabel ?? "Own")
        return Self.primaryLine(owner: who, capturedAt: capturedAt)
    }

    static func primaryLine(owner: String, capturedAt: String?) -> String {
        [owner, shortDate(from: capturedAt)].compactMap { $0 }.joined(separator: " · ")
    }

    package var secondaryMetadataLine: String {
        metadataLine(showsCutout: transparentURL != nil && !useOriginal && sourceURL == transparentURL)
    }

    static func secondaryLine(marks: [String] = [], parts: [String?]) -> String {
        (marks + parts.compactMap { $0 }).filter { !$0.isEmpty }.joined(separator: " · ")
    }

    fileprivate func metadataLine(showsCutout: Bool) -> String {
        let representation =
            if case .local = source {
                status ?? "Uploading"
            } else if showsCutout {
                "Cutout · Derived"
            } else {
                "Original"
            }
        return Self.secondaryLine(parts: [representation, cameraLabel])
    }

    private var sourceURL: URL? {
        if case .remote(let url) = source { return url }
        return nil
    }

    package static func shortDate(from raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        let prefix = String(raw.prefix(10))
        return DatePresentation.format(day: prefix, as: .monthDay) ?? prefix
    }
}

/// Subtle top-left badge over a photo tile naming its cover or borrowed status.
package struct PhotoCornerPill: View {
    let text: String
    var prominent = false

    package init(text: String, prominent: Bool = false) {
        self.text = text
        self.prominent = prominent
    }

    package var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(prominent ? CubbyTokens.onInteraction : CubbyTokens.foreground)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(
                Capsule()
                    .fill(prominent ? CubbyTokens.interaction : CubbyTokens.surface.opacity(0.92))
            )
            .overlay {
                if !prominent {
                    Capsule().strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                }
            }
            .accessibilityLabel(text)
    }
}

/// Quiet, always-visible 2-line metadata footer rendered below every photo tile.
package struct PhotoMetadataFooter: View {
    let primary: String
    let secondary: String

    package init(primary: String, secondary: String) {
        self.primary = primary
        self.secondary = secondary
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(primary)
                .font(.caption2.weight(.medium))
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Text(secondary)
                .font(.caption2)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

package struct PhotoAttachmentImage: View {
    package let photo: PhotoAttachment
    /// The box's point width this image renders at, or nil for an unbounded original (the
    /// full-size preview). Forwarded to `ImageTransform.transformed` so a given rendered size
    /// always requests the same CF-transformed rung as the web client.
    package let renderedWidth: CGFloat?
    package var contentMode: ContentMode = .fit
    package var overrideURL: URL? = nil
    @State private var retry = 0
    @State private var useCanonicalURL = false

    package init(
        photo: PhotoAttachment,
        renderedWidth: CGFloat?,
        contentMode: ContentMode = .fit,
        overrideURL: URL? = nil
    ) {
        self.photo = photo
        self.renderedWidth = renderedWidth
        self.contentMode = contentMode
        self.overrideURL = overrideURL
    }

    package var body: some View {
        switch photo.source {
        case .local(let image):
            Image(image, scale: 1, label: Text(photo.filename))
                .resizable()
                .aspectRatio(contentMode: contentMode)
        case .remote(let url):
            let effectiveURL = overrideURL ?? url
            let displayURL =
                (!useCanonicalURL
                    ? renderedWidth.map { ImageTransform.transformed(effectiveURL, renderedWidth: $0) } : nil)
                ?? effectiveURL
            LazyImage(url: displayURL) { state in
                if let image = state.image {
                    image
                        .resizable()
                        .aspectRatio(contentMode: contentMode)
                } else if state.error != nil {
                    VStack(spacing: CubbyTokens.Space.sm) {
                        Image(.brokenImage)
                            .foregroundStyle(.secondary)
                        Button {
                            useCanonicalURL = true
                            retry += 1
                        } label: {
                            Text("Retry photo")
                                .font(.caption)
                                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.bordered)
                    }
                } else {
                    LoadingIndicator(label: "Loading photo")
                }
            }
            .onCompletion { result in
                if case .failure = result, !useCanonicalURL, renderedWidth != nil {
                    useCanonicalURL = true
                }
            }
            .id("\(displayURL.absoluteString)#\(retry)")
            .onChange(of: effectiveURL) { _, _ in useCanonicalURL = false }
            .accessibilityLabel(photo.filename)
        }
    }
}

package struct PhotoBatch: View {
    package let photos: [PhotoAttachment]
    @State private var selection: Selection?

    package init(photos: [PhotoAttachment]) {
        self.photos = photos
    }
    private struct Selection: Identifiable { let id: String }

    package var body: some View {
        LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 110), spacing: CubbyTokens.Space.sm)],
            spacing: CubbyTokens.Space.sm
        ) {
            ForEach(photos) { photo in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Button {
                        selection = Selection(id: photo.id)
                    } label: {
                        PhotoAttachmentImage(photo: photo, renderedWidth: 160, contentMode: .fill)
                            .frame(maxWidth: .infinity).frame(height: 110)
                            .background(CubbyTokens.well)
                            .clipShape(
                                RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                            )
                            .overlay(alignment: .topLeading) {
                                if photo.isCover {
                                    PhotoCornerPill(text: "Cover", prominent: true).padding(
                                        CubbyTokens.Space.sm)
                                } else if photo.isBorrowed {
                                    PhotoCornerPill(text: "Borrowed").padding(CubbyTokens.Space.sm)
                                }
                            }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Preview \(photo.filename)")
                    PhotoMetadataFooter(
                        primary: photo.primaryMetadataLine,
                        secondary: photo.status ?? photo.secondaryMetadataLine)
                }
            }
        }
        .photoPreviewPresentation(item: $selection) {
            PhotoViewer(photos: photos, selectedID: $0.id)
        }
    }
}

package struct PhotoViewer: View {
    package let photos: [PhotoAttachment]
    @State private var index: Int
    @State private var showCutout: Bool
    @State private var zoomScale: CGFloat = 1
    @State private var steadyZoomScale: CGFloat = 1
    @State private var panOffset: CGSize = .zero
    @State private var steadyPanOffset: CGSize = .zero
    @State private var showingImageChain = false
    @State private var pushedRoute: Route?
    @State private var pendingHide: PendingHide?
    @State private var mutating = false
    @State private var mutationNotice: String?
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.previewReduceMotion) private var previewReduceMotion

    private struct PendingHide: Identifiable {
        let id = UUID()
        let entity: EntityKey
        let entityID: String
        let imageID: ImageCode
    }

    private var effectiveReduceMotion: Bool { reduceMotion || previewReduceMotion }

    package init(photos: [PhotoAttachment], selectedID: String, initialCutout: Bool = false) {
        self.photos = photos
        // Each presentation seeds the index from the selected photo. The item-based callers
        // also use selectedID as sheet identity.
        _index = State(initialValue: photos.firstIndex(where: { $0.id == selectedID }) ?? 0)  // state-init-ok
        _showCutout = State(initialValue: initialCutout)  // state-init-ok
    }

    private var currentPhoto: PhotoAttachment? {
        photos.indices.contains(index) ? photos[index] : nil
    }

    package var body: some View {
        NavigationStack {
            if let photo = currentPhoto {
                VStack(spacing: CubbyTokens.Space.sm) {
                    #if os(iOS)
                        TabView(selection: $index) {
                            ForEach(Array(photos.enumerated()), id: \.element.id) { offset, item in
                                zoomableImage(item)
                                    .tag(offset)
                            }
                        }
                        .tabViewStyle(.page(indexDisplayMode: .never))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    #else
                        zoomableImage(photo)
                            .id(photo.id)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    #endif

                    if photo.hasBothRepresentations {
                        Picker("Representation", selection: $showCutout) {
                            Text("Original").tag(false)
                            Text("Cutout").tag(true)
                        }
                        .pickerStyle(.segmented)
                        .frame(maxWidth: 240)
                        .accessibilityIdentifier("photo.preview.representation")
                    }

                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack(spacing: CubbyTokens.Space.sm) {
                            if photo.isCover { PhotoCornerPill(text: "Cover", prominent: true) }
                            if photo.isBorrowed { PhotoCornerPill(text: "Borrowed") }
                            Text(photo.primaryMetadataLine)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(.secondary)
                            Spacer()
                            if photos.count > 1 {
                                Text("\(index + 1) of \(photos.count)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Text(photo.metadataLine(showsCutout: showCutout && photo.transparentURL != nil))
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        if let mutationNotice {
                            Text(mutationNotice)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.interaction)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if photos.count > 1 {
                        HStack {
                            Button {
                                index -= 1
                            } label: {
                                Label("Previous", icon: .chevronLeft)
                                    .frame(
                                        minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget,
                                        alignment: .leading
                                    )
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            .disabled(index == 0)
                            .accessibilityIdentifier("photo.preview.previous")
                            Spacer()
                            Button {
                                index += 1
                            } label: {
                                Label("Next", icon: .chevronRight)
                                    .frame(
                                        minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget,
                                        alignment: .trailing
                                    )
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            .disabled(index + 1 == photos.count)
                            .accessibilityIdentifier("photo.preview.next")
                        }
                        .font(.subheadline)
                    }
                }
                .padding(CubbyTokens.Space.md)
                .navigationTitle(photo.filename)
                #if os(iOS)
                    .navigationBarTitleDisplayMode(.inline)
                #endif
                #if os(macOS)
                    .onKeyPress(.leftArrow) {
                        guard index > 0 else { return .ignored }
                        index -= 1
                        return .handled
                    }
                    .onKeyPress(.rightArrow) {
                        guard index + 1 < photos.count else { return .ignored }
                        index += 1
                        return .handled
                    }
                #endif
                .onChange(of: index) { _, _ in
                    zoomScale = 1
                    steadyZoomScale = 1
                    panOffset = .zero
                    steadyPanOffset = .zero
                    showCutout = false
                    mutationNotice = nil
                }
                .onChange(of: mutationNotice) { _, notice in
                    guard let notice else { return }
                    AccessibilityNotification.Announcement(notice).post()
                }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { dismiss() }
                            .keyboardShortcut(.cancelAction)
                            .accessibilityIdentifier("photo.preview.close")
                    }
                    ToolbarItem(placement: .primaryAction) {
                        Menu {
                            photoActions(photo)
                        } label: {
                            Label("Actions", icon: .more)
                        }
                        .disabled(mutating)
                        .accessibilityIdentifier("photo.preview.actions")
                    }
                }
                .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
                .navigationDestination(item: $pushedRoute) { RouteDestinationView(route: $0) }
                .confirmationDialog(
                    "Hide this photo from this record?",
                    isPresented: Binding(get: { pendingHide != nil }, set: { if !$0 { pendingHide = nil } }),
                    titleVisibility: .visible,
                    presenting: pendingHide
                ) { target in
                    Button("Hide from this record", role: .destructive) {
                        Task {
                            await setImageHidden(
                                entity: target.entity, entityID: target.entityID, imageID: target.imageID)
                        }
                    }
                    Button("Cancel", role: .cancel) {}
                } message: { _ in
                    Text("The photo stays on its original record, but won’t appear on this one.")
                }
                .popover(isPresented: $showingImageChain) {
                    if let entity = photo.subjectEntity, let id = photo.subjectID {
                        NavigationStack {
                            DisplayImageChainView(subject: EntityRef(entity: entity, id: id)) {
                                showingImageChain = false
                            }
                            .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
                        }
                    }
                }
            }
        }
        .restorePresentationColorScheme()
    }

    @ViewBuilder
    private func zoomableImage(_ photo: PhotoAttachment) -> some View {
        let overrideURL: URL? = {
            if showCutout, let transparent = photo.transparentURL { return transparent }
            if let original = photo.originalURL { return original }
            return nil
        }()
        GeometryReader { proxy in
            PhotoAttachmentImage(
                photo: photo, renderedWidth: nil, contentMode: .fit, overrideURL: overrideURL
            )
            .frame(width: proxy.size.width, height: proxy.size.height)
            .scaleEffect(zoomScale)
            .offset(panOffset)
            .clipped()
            .contentShape(Rectangle())
            .gesture(
                MagnifyGesture()
                    .onChanged { value in
                        zoomScale = min(max(steadyZoomScale * value.magnification, 1), 4)
                        if zoomScale <= 1.01 {
                            panOffset = .zero
                            steadyPanOffset = .zero
                        } else {
                            panOffset = clampedPan(steadyPanOffset, in: proxy.size, scale: zoomScale)
                        }
                    }
                    .onEnded { _ in
                        steadyZoomScale = zoomScale
                        steadyPanOffset = panOffset
                    }
            )
            .simultaneousGesture(
                DragGesture(minimumDistance: 4)
                    .onChanged { value in
                        guard zoomScale > 1.01 else { return }
                        let candidate = CGSize(
                            width: steadyPanOffset.width + value.translation.width,
                            height: steadyPanOffset.height + value.translation.height)
                        panOffset = clampedPan(candidate, in: proxy.size, scale: zoomScale)
                    }
                    .onEnded { _ in
                        guard zoomScale > 1.01 else { return }
                        steadyPanOffset = panOffset
                    },
                isEnabled: zoomScale > 1.01
            )
            .onTapGesture(count: 2) {
                toggleZoom()
            }
            .accessibilityAction(named: zoomScale > 1.05 ? "Reset zoom" : "Zoom in") {
                toggleZoom()
            }
            .contextMenu { photoActions(photo) }
        }
    }

    private func toggleZoom() {
        withAnimation(effectiveReduceMotion ? nil : .snappy) {
            if zoomScale > 1.05 {
                zoomScale = 1
                steadyZoomScale = 1
                panOffset = .zero
                steadyPanOffset = .zero
            } else {
                zoomScale = 2.2
                steadyZoomScale = 2.2
            }
        }
    }

    private func clampedPan(_ offset: CGSize, in size: CGSize, scale: CGFloat) -> CGSize {
        let maxX = max(0, (size.width * (scale - 1)) / 2)
        let maxY = max(0, (size.height * (scale - 1)) / 2)
        return CGSize(
            width: min(max(offset.width, -maxX), maxX),
            height: min(max(offset.height, -maxY), maxY))
    }

    @ViewBuilder
    private func photoActions(_ photo: PhotoAttachment) -> some View {
        if let subjectEntity = photo.subjectEntity, let subjectID = photo.subjectID,
            let imageID = photo.imageID
        {
            Button(
                photo.isCover ? "Reset cover to auto" : "Pin as cover",
                systemImage: photo.isCover ? CubbyIcon.undo.systemName : CubbyIcon.pin.systemName
            ) {
                Task {
                    await setCoverPreference(
                        entity: subjectEntity, entityID: subjectID,
                        mode: photo.isCover ? .auto : .pinned,
                        imageID: photo.isCover ? nil : ImageCode(imageID))
                }
            }
            if photo.isBorrowed {
                DestructiveButton("Hide from this record", icon: .hide) {
                    pendingHide = PendingHide(
                        entity: subjectEntity, entityID: subjectID, imageID: ImageCode(imageID))
                }
            }
            Button("Inspect source", systemImage: CubbyIcon.photos.systemName) {
                showingImageChain = true
            }
        }
        if let imageID = photo.imageID {
            Button(
                photo.useOriginal ? "Allow cutout" : "Use original",
                systemImage: CubbyIcon.image.systemName
            ) {
                Task { await toggleUseOriginal(imageID: imageID, useOriginal: !photo.useOriginal) }
            }
        }
        if let ownerRoute = photo.ownerRoute {
            Button("Open owner", systemImage: CubbyIcon.externalLink.systemName) {
                pushedRoute = ownerRoute
            }
        }
        if let imageID = photo.imageID {
            Button("View Image details", systemImage: CubbyIcon.info.systemName) {
                pushedRoute = .entityDetail(.image, id: imageID)
            }
            .accessibilityIdentifier("photo.preview.details")
        }
    }

    private func setCoverPreference(
        entity: EntityKey, entityID: String, mode: EntityImageCoverMode, imageID: ImageCode?
    ) async {
        mutating = true
        defer { mutating = false }
        do {
            _ = try await appModel.client.setEntityCoverPreference(
                .init(
                    entity: EntityRefInput(entityKind: entity, entityId: entityID),
                    mode: mode,
                    imageId: imageID.map { .value($0) } ?? .absent))
            appModel.recordEntityMutation(keys: [entity, .image])
            mutationNotice = mode == .pinned ? "Pinned as cover" : "Cover reset to auto"
        } catch {
            mutationNotice = error.userMessage
        }
    }

    private func setImageHidden(entity: EntityKey, entityID: String, imageID: ImageCode) async {
        mutating = true
        defer { mutating = false }
        do {
            _ = try await appModel.client.setEntityImageHidden(
                .init(
                    entity: EntityRefInput(entityKind: entity, entityId: entityID),
                    imageId: imageID,
                    hidden: true))
            appModel.recordEntityMutation(keys: [entity, .image])
            mutationNotice = "Hidden from this record"
        } catch {
            mutationNotice = error.userMessage
        }
    }

    private func toggleUseOriginal(imageID: String, useOriginal: Bool) async {
        mutating = true
        defer { mutating = false }
        do {
            let patch = EntityPatch(values: ["useOriginal": .bool(useOriginal)])
            try await appModel.client.update(EntityCatalog[.image], id: imageID, patch: patch)
            // Only Image rows changed; broadcasting every key refetched every open screen.
            appModel.recordEntityMutation(keys: [.image])
            mutationNotice = useOriginal ? "Saved: always use original" : "Saved: allow cutout"
        } catch {
            mutationNotice = error.userMessage
        }
    }
}

package extension View {
    /// Photo viewing fills an iPhone and remains a bounded page on larger Apple platforms.
    func photoPreviewPresentation<Destination: View>(
        isPresented: Binding<Bool>,
        @ViewBuilder content: @escaping () -> Destination
    ) -> some View {
        let item = Binding<PhotoPreviewBooleanItem?>(
            get: { isPresented.wrappedValue ? PhotoPreviewBooleanItem() : nil },
            set: { isPresented.wrappedValue = $0 != nil })
        return modifier(PhotoPreviewItemPresentation(item: item) { _ in content() })
    }

    func photoPreviewPresentation<Item: Identifiable, Destination: View>(
        item: Binding<Item?>,
        @ViewBuilder content: @escaping (Item) -> Destination
    ) -> some View {
        modifier(PhotoPreviewItemPresentation(item: item, destination: content))
    }
}

private struct PhotoPreviewBooleanItem: Identifiable {
    let id = 0
}

private struct PhotoPreviewItemPresentation<Item: Identifiable, Destination: View>: ViewModifier {
    @Binding var item: Item?
    let destination: (Item) -> Destination

    @ViewBuilder
    func body(content: Content) -> some View {
        #if os(iOS)
            if UIDevice.current.userInterfaceIdiom == .phone {
                content.fullScreenCover(item: $item) {
                    destination($0).restorePresentationColorScheme()
                }
            } else {
                content.sheet(item: $item) { destination($0).nativeSheet(.preview) }
            }
        #else
            content.sheet(item: $item) { destination($0).nativeSheet(.preview) }
        #endif
    }
}
