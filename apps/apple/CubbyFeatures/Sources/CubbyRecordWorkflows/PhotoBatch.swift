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
    package var sourceClass: String? = nil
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
        sourceClass: String? = nil,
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
        self.sourceClass = sourceClass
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
        let who: String =
            if isBorrowed {
                ownerLabel ?? ownerID ?? "Borrowed"
            } else {
                ownerLabel ?? "Own"
            }
        let dateText = Self.shortDate(from: capturedAt)
        return [who, dateText].compactMap { $0 }.joined(separator: " · ")
    }

    package var secondaryMetadataLine: String {
        metadataLine(showsCutout: transparentURL != nil && !useOriginal && sourceURL == transparentURL)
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
        return [representation, cameraLabel].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(
            separator: " · ")
    }

    private var sourceURL: URL? {
        if case .remote(let url) = source { return url }
        return nil
    }

    package static func shortDate(from raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        let prefix = String(raw.prefix(10))
        let formatter = DateFormatter()  // display-format-ok: POSIX day parse
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        guard let date = formatter.date(from: prefix) else { return prefix }
        return date.formatted(.dateTime.month(.abbreviated).day())  // display-format-ok: camera day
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
            .foregroundStyle(prominent ? CubbyTokens.onInteraction : Color.primary)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(
                Capsule()
                    .fill(prominent ? CubbyTokens.interaction.opacity(0.92) : Color.clear)
                    .background(.ultraThinMaterial, in: Capsule())
            )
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
                .foregroundStyle(.tertiary)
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
                        Button("Retry photo") {
                            useCanonicalURL = true
                            retry += 1
                        }
                        .font(.caption)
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
    package var onRemove: ((String) -> Void)? = nil
    @State private var selection: Selection?

    package init(photos: [PhotoAttachment], onRemove: ((String) -> Void)? = nil) {
        self.photos = photos
        self.onRemove = onRemove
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
                    if let onRemove {
                        Button("Remove", role: .destructive) { onRemove(photo.id) }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Remove \(photo.filename)")
                    }
                }
            }
        }
        .photoPreviewPresentation(item: $selection) {
            PhotoPreview(photos: photos, selectedID: $0.id)
        }
    }
}

package struct PhotoPreview: View {
    package let photos: [PhotoAttachment]
    @State private var index: Int
    @State private var showCutout: Bool
    @State private var zoomScale: CGFloat = 1
    @State private var steadyZoomScale: CGFloat = 1
    @State private var showingImageChain = false
    @State private var mutating = false
    @State private var mutationNotice: String?
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss

    package init(photos: [PhotoAttachment], selectedID: String, initialCutout: Bool = false) {
        self.photos = photos
        // Presented via `.photoPreviewPresentation(item:)`, whose item id IS `selectedID` — the
        // presentation identity and the value seeding `index` are the same value, so they can't
        // diverge across a re-presentation.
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
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Text(photo.metadataLine(showsCutout: showCutout && photo.transparentURL != nil))
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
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
                            }
                            .disabled(index == 0)
                            .accessibilityIdentifier("photo.preview.previous")
                            Spacer()
                            Button {
                                index += 1
                            } label: {
                                Label("Next", icon: .chevronRight)
                            }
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
                .onChange(of: index) { _, _ in
                    zoomScale = 1
                    steadyZoomScale = 1
                    showCutout = false
                    mutationNotice = nil
                }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { dismiss() }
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
        PhotoAttachmentImage(photo: photo, renderedWidth: nil, contentMode: .fit, overrideURL: overrideURL)
            .scaleEffect(zoomScale)
            .gesture(
                MagnifyGesture()
                    .onChanged { value in
                        zoomScale = min(max(steadyZoomScale * value.magnification, 1), 4)
                    }
                    .onEnded { _ in
                        steadyZoomScale = zoomScale
                    }
            )
            .onTapGesture(count: 2) {
                withAnimation(.snappy) {
                    if zoomScale > 1.05 {
                        zoomScale = 1
                        steadyZoomScale = 1
                    } else {
                        zoomScale = 2.2
                        steadyZoomScale = 2.2
                    }
                }
            }
            .contextMenu { photoActions(photo) }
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
                Button("Hide from this record", systemImage: CubbyIcon.hide.systemName, role: .destructive) {
                    Task {
                        await setImageHidden(
                            entity: subjectEntity, entityID: subjectID, imageID: ImageCode(imageID))
                    }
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
            NavigationLink(value: ownerRoute) {
                Label("Open owner", icon: .externalLink)
            }
        }
        if let imageID = photo.imageID {
            NavigationLink {
                RouteDestinationView(route: .entityDetail(.image, id: imageID))
            } label: {
                Label("View Image details", icon: .info)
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
        modifier(PhotoPreviewBooleanPresentation(isPresented: isPresented, destination: content))
    }

    func photoPreviewPresentation<Item: Identifiable, Destination: View>(
        item: Binding<Item?>,
        @ViewBuilder content: @escaping (Item) -> Destination
    ) -> some View {
        modifier(PhotoPreviewItemPresentation(item: item, destination: content))
    }
}

private struct PhotoPreviewBooleanPresentation<Destination: View>: ViewModifier {
    @Binding var isPresented: Bool
    let destination: () -> Destination

    @ViewBuilder
    func body(content: Content) -> some View {
        #if os(iOS)
            if UIDevice.current.userInterfaceIdiom == .phone {
                content.fullScreenCover(isPresented: $isPresented) {
                    destination().restorePresentationColorScheme()
                }
            } else {
                content.sheet(isPresented: $isPresented) { destination().nativeSheet(.preview) }
            }
        #else
            content.sheet(isPresented: $isPresented) { destination().nativeSheet(.preview) }
        #endif
    }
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
