import CubbyAPI
import CubbyAppCore
import CubbyDesignSystem
import CubbyFinance
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// The renderers for a detail screen's declared parts: the hero, a `fields` section, a
/// `relation` section, and the journal variant's entry cards. Every value is read off
/// `EntityRow.raw` by `FieldDescriptor.key`; nothing here knows an entity by name.

// MARK: - Hero

struct EntityHeroView<Actions: View>: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    @ViewBuilder let actions: Actions

    @Environment(AppModel.self) private var app
    @State private var showingPhoto = false
    @State private var showingImageChain = false

    private var presentation: EntityPresentation { descriptor.presentation }
    private var imageSubject: EntityRef { EntityRef(entity: descriptor.key, id: row.id) }
    let title: String
    let showsTitle: Bool
    let showsHeaderCaption: Bool
    /// True when a notice directly under the hero already gives the header's state reason in full.
    let hidesStateReason: Bool
    /// When set, a record with no image shows an add-photo tile where its photo would be.
    let onAddPhoto: (() -> Void)?

    init(
        descriptor: EntityDescriptor, row: EntityRow, showsTitle: Bool? = nil,
        hidesStateReason: Bool = false, onAddPhoto: (() -> Void)? = nil,
        title: String? = nil, showsHeaderCaption: Bool = true,
        @ViewBuilder actions: () -> Actions
    ) {
        self.descriptor = descriptor
        self.row = row
        self.title = title ?? row.title
        self.showsTitle = showsTitle ?? true
        self.showsHeaderCaption = showsHeaderCaption
        self.hidesStateReason = hidesStateReason
        self.onAddPhoto = onAddPhoto
        self.actions = actions()
    }

    /// iPhone puts a 92-point tile beside the title, or the full-width banner a record declares
    /// (`detail.heroMedia: "banner"`); iPad and Mac keep the 56-point image beside the title.
    private enum Media { case banner, tile, side }

    private var media: Media {
        #if os(iOS)
            guard UIDevice.current.userInterfaceIdiom == .phone else { return .side }
            return presentation.detailHeroMedia == "banner" ? .banner : .tile
        #else
            return .side
        #endif
    }

    private var imageSize: CGFloat { media == .tile ? 92 : 56 }

    var body: some View {
        Group {
            if let photo = heroPhoto, media == .banner {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    photoButton(photo, fullWidth: true)
                        .modifier(ImageChainEntry(enabled: explainsImage, isPresented: $showingImageChain))
                    summary
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(alignment: .center, spacing: CubbyTokens.Space.md) {
                    if let photo = heroPhoto {
                        photoButton(photo, fullWidth: false)
                            .modifier(
                                ImageChainEntry(enabled: explainsImage, isPresented: $showingImageChain))
                    } else if let onAddPhoto, row.imageURL == nil, descriptor.recordEmoji(in: row) == nil {
                        addPhotoTile(onAddPhoto)
                    } else if showsPlaceholder {
                        MediaCover(
                            url: row.imageURL, size: imageSize, symbol: descriptor.recordSymbol(in: row),
                            emoji: descriptor.recordEmoji(in: row)
                        )
                        .accessibilityHidden(!explainsImage)
                        .accessibilityLabel("Display image")
                        .modifier(ImageChainEntry(enabled: explainsImage, isPresented: $showingImageChain))
                    }
                    summary
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            let facts = RecordHeaderFacts(descriptor: descriptor, row: row)
            if facts.hasContent { facts }
            actions
        }
        .environment(\.logoPlate, descriptor.key.showsLogo)
        .onChange(of: imageSubject) { _, _ in showingImageChain = false }
        .popover(isPresented: $showingImageChain) {
            NavigationStack {
                DisplayImageChainView(subject: imageSubject) {
                    showingImageChain = false
                }
                .id(imageSubject.stableKey)
                .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
            }
        }
    }

    /// Without a photo, the iPhone title leads unless the record has an image or emoji of its
    /// own; iPad and Mac keep the entity glyph beside the title, except on Runs which lead with
    /// their purpose pill instead of a generic box placeholder.
    private var showsPlaceholder: Bool {
        if descriptor.key == .run && row.imageURL == nil && descriptor.recordEmoji(in: row) == nil {
            return false
        }
        return media == .side || row.imageURL != nil || descriptor.recordEmoji(in: row) != nil
    }

    /// The empty hero's quiet invitation: a dashed tile with the camera glyph, opening the picker.
    private func addPhotoTile(_ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(.camera)
                .font(.title3)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(width: imageSize, height: imageSize)
                .background(CubbyTokens.well, in: .rect(cornerRadius: CubbyTokens.Radius.control))
                .overlay {
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                        .strokeBorder(CubbyTokens.hairline, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Add photo")
        .accessibilityIdentifier("detail.hero.addPhoto")
    }

    private func photoButton(_ photo: PhotoAttachment, fullWidth: Bool) -> some View {
        let contentMode: ContentMode =
            DisplayMediaRepresentation.prefersContainFit(
                entityKind: descriptor.key,
                purpose: photo.purpose,
                source: photo.imageSource
            ) ? .fit : .fill
        return Button {
            showingPhoto = true
        } label: {
            Group {
                if fullWidth {
                    // Capped near a third of the viewport so the glance stays on the first screen.
                    PhotoAttachmentImage(photo: photo, renderedWidth: 430, contentMode: contentMode)
                        .frame(maxWidth: .infinity)
                        .containerRelativeFrame(.vertical) { length, _ in min(320, length / 3) }
                } else {
                    PhotoAttachmentImage(photo: photo, renderedWidth: imageSize, contentMode: contentMode)
                        .frame(width: imageSize, height: imageSize)
                }
            }
            .background(CubbyTokens.well)
            .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous))
            .clipped()
            .overlay(alignment: .topLeading) {
                // The 56pt thumb is too small for a corner pill; its "Borrowed · …" caption says it.
                if photo.isBorrowed && fullWidth {
                    PhotoCornerPill(text: "Borrowed").padding(CubbyTokens.Space.sm)
                }
            }
            .overlay {
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous).strokeBorder(
                    CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Preview \(photo.filename)")
        .accessibilityHint(gallery.count > 1 ? "Opens \(gallery.count) photos" : "")
        .photoPreviewPresentation(isPresented: $showingPhoto) {
            PhotoViewer(photos: gallery, selectedID: photo.id)
        }
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if showsTitle {
                Text(title)
                    .font(media == .tile ? .title3.weight(.semibold) : .headline)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .accessibilityAddTraits(.isHeader)
            }
            // The declared kind and state, each drawn once, plus Apple's current-device marker.
            let kind = descriptor.recordKind(in: row.raw)
            let state = descriptor.recordState(for: row)
            let currentMarker = app.currentMarkerLabel(for: descriptor.key, row: row)
            if kind != nil || state != nil || currentMarker != nil {
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    if let currentMarker { CurrentDeviceBadge(label: currentMarker) }
                    if let kind { StatusPill(kind: kind) }
                    if let state {
                        StatusPill(
                            state: state, size: .header,
                            trailing: hidesStateReason ? .some(nil) : nil)
                    }
                }
                .padding(.vertical, CubbyTokens.Space.xs)
            }
            headerMetadata
            if explainsImage {
                Button {
                    showingImageChain = true
                } label: {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Image(heroPhoto?.isBorrowed == true ? .inherited : .photos)
                            .font(.caption2)
                        Text(heroSourcePillLabel)
                            .font(.caption2.weight(.medium))
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    // A rounded rect, not a capsule, so a wrapped second line keeps its corners.
                    .background(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous).fill(
                            CubbyTokens.well)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                            .strokeBorder(
                                CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                    )
                    .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Why this cover image")
                .accessibilityIdentifier("detail.hero.whyImage")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var heroSourcePillLabel: String {
        guard let photo = heroPhoto else { return "Why this cover" }
        if photo.isBorrowed {
            if let owner = photo.ownerLabel, !owner.isEmpty {
                return "Borrowed · \(owner)"
            }
            return "Borrowed cover"
        }
        return "Why this cover"
    }

    @ViewBuilder private var headerMetadata: some View {
        // The record code lives in More → Copy shortcode, not the header line.
        let path = RecordBreadcrumb(row: row)
        path
        if showsHeaderCaption,
            let line = DetailHeaderLine.text(descriptor: descriptor, row: row, showsPath: path.links.isEmpty)
        {
            Text(line)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(2)
                .textSelection(.enabled)
        }
    }

    /// A shown display image can explain which source supplied it; an Image record is its own.
    private var explainsImage: Bool { row.imageURL != nil && descriptor.key != .image }

    private var heroPhoto: PhotoAttachment? {
        DetailHeroMedia.heroPhoto(descriptor: descriptor, row: row)
    }

    /// The full-screen gallery: resolved display images with provenance, or uploaded attachments.
    private var gallery: [PhotoAttachment] {
        DetailHeroMedia.gallery(descriptor: descriptor, row: row)
    }
}

/// Pure, testable projection from a detail `EntityRow`'s typed `displayCover` / `displayImages`
/// payloads to the hero and gallery `PhotoAttachment`s.
enum DetailHeroMedia {
    static func heroPhoto(descriptor: EntityDescriptor, row: EntityRow) -> PhotoAttachment? {
        guard descriptor.presentation.heroImages else { return nil }
        let media = row.displayMedia
        if let cover = media.heroImage {
            return attachment(
                from: cover,
                descriptor: descriptor,
                row: row,
                surface: .hero,
                isCover: true)
        }
        guard !media.isCoverDisabled, !media.hasExplicitCover, let url = row.imageURL else { return nil }
        return PhotoAttachment(
            id: row.id,
            filename: row.title,
            source: .remote(url),
            imageID: descriptor.key == .image ? nil : row.raw["coverImageId"]?.stringValue,
            originalURL: url,
            isCover: true,
            purpose: descriptor.key == .image ? row.raw.recordValue("purpose")?.stringValue : nil,
            imageSource: descriptor.key == .image ? row.raw.recordValue("source")?.stringValue : nil,
            subjectEntity: descriptor.key,
            subjectID: row.id)
    }

    static func gallery(descriptor: EntityDescriptor, row: EntityRow) -> [PhotoAttachment] {
        let media = row.displayMedia
        let display = media.gallery.compactMap { item in
            attachment(
                from: item,
                descriptor: descriptor,
                row: row,
                surface: .viewer,
                isCover: media.isCover(item))
        }
        if !display.isEmpty { return display }
        guard let cover = heroPhoto(descriptor: descriptor, row: row) else { return [] }
        let others = (row.raw["attachments"]?.arrayValue ?? []).compactMap { attachment -> PhotoAttachment? in
            guard attachment["status"]?.stringValue?.uppercased() == "UPLOADED",
                let id = attachment["id"]?.stringValue, id != cover.imageID,
                let url = attachment.recordValue("url")?.stringValue.flatMap(URL.init(string:)),
                url != row.imageURL
            else { return nil }
            return PhotoAttachment(
                id: id,
                filename: attachment["filename"]?.stringValue ?? row.title,
                source: .remote(url),
                imageID: id,
                originalURL: url,
                purpose: attachment["purpose"]?.stringValue,
                imageSource: attachment["source"]?.stringValue,
                subjectEntity: descriptor.key,
                subjectID: row.id)
        }
        return [cover] + others
    }

    static func summaryPhotos(gallery: [PhotoAttachment], descriptor: EntityDescriptor, row: EntityRow)
        -> [SummaryPhoto]
    {
        let coverURL: URL? =
            if let hero = DetailHeroMedia.heroPhoto(descriptor: descriptor, row: row),
                case .remote(let url) = hero.source
            {
                url
            } else {
                row.imageURL
            }
        return gallery.compactMap { photo in
            guard case .remote(let url) = photo.source else { return nil }
            return SummaryPhoto(
                id: photo.id, url: photo.originalURL ?? url, label: photo.filename,
                cutoutURL: photo.transparentURL, isCover: photo.isCover,
                cutoutIsCover: photo.isCover && coverURL != nil && coverURL == photo.transparentURL)
        }
    }

    static func attachment(
        from item: DisplayImageSummary,
        descriptor: EntityDescriptor,
        row: EntityRow,
        surface: DisplayMediaSurface,
        isCover: Bool
    ) -> PhotoAttachment? {
        guard let resolvedURL = item.resolvedURL(surface: surface, entityKind: descriptor.key) else {
            return nil
        }
        let owner = item.owner
        let isOwn = item.isOwn(forSubjectID: row.id)
        return PhotoAttachment(
            id: item.id.rawValue,
            filename: item.resolvedOwnerLabel ?? row.title,
            source: .remote(resolvedURL),
            imageID: item.id.rawValue,
            originalURL: item.originalURL ?? resolvedURL,
            transparentURL: item.transparentURL,
            isCover: isCover,
            isBorrowed: !isOwn,
            purpose: descriptor.key == .image ? row.raw.recordValue("purpose")?.stringValue : nil,
            imageSource: descriptor.key == .image ? row.raw.recordValue("source")?.stringValue : nil,
            ownerEntity: owner?.entityKind,
            ownerID: owner?.entityId,
            ownerLabel: item.resolvedOwnerLabel,
            capturedAt: item.resolvedObservedAt,
            cameraLabel: item.resolvedCaptureDeviceLabel,
            subjectEntity: descriptor.key,
            subjectID: row.id,
            useOriginal: item.prefersOriginalOverCutout)
    }
}

struct DetailPhotoGallery: View {
    let photos: [SummaryPhoto]
    let gallery: [PhotoAttachment]
    @State private var selection: Selection?

    private struct Selection: Identifiable {
        let id: String
        let cutout: Bool
    }

    var body: some View {
        CompactPhotoGridView(photos: photos) { photo, cutout in
            selection = Selection(id: photo.id, cutout: cutout)
        }
        .photoPreviewPresentation(item: $selection) { selected in
            PhotoViewer(photos: gallery, selectedID: selected.id, initialCutout: selected.cutout)
        }
    }
}

/// The server supplies the path in ancestor order, including each navigation target.
package struct RecordBreadcrumb: View {
    @Environment(AppModel.self) private var app
    let links: [RecordReference]

    package init(row: EntityRow) {
        links = (row.raw["breadcrumb"]?.arrayValue ?? []).compactMap { crumb in
            guard let key = crumb["entity"]?.stringValue.flatMap(EntityKey.init(rawValue:)),
                let id = crumb["id"]?.stringValue, let name = crumb["name"]?.stringValue
            else { return nil }
            return RecordReference(entity: key, id: id, title: name)
        }
    }

    package var body: some View {
        if !links.isEmpty {
            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                ForEach(links, id: \.self) { link in
                    HStack(spacing: CubbyTokens.Space.xs) {
                        if link != links.first {
                            Image(.chevronRight).font(.caption2)
                                .foregroundStyle(.secondary).accessibilityHidden(true)
                        }
                        // A List row can activate every NavigationLink in the breadcrumb.
                        // Give each plain button its own destination.
                        RecordReferenceLink(ref: link, style: .field) {
                            app.navigator.openRecord(RecordSelection(key: link.entity, id: link.targetID))
                        }
                        .font(.footnote)
                    }
                }
            }
        }
    }
}

/// The hero's caption: "Home › Shelf B · Ordered 2026-09-08" from the detail read's projected
/// breadcrumb and the declared `hero.when`; the record's first summary fact when it has neither.
/// `hero.when` reads in the date's tense: its `futureLabel` ("Planned") while the date is ahead
/// of the household's today, its `label` ("Eaten") from that day on — as web's header does.
enum DetailHeaderLine {
    static func text(descriptor: EntityDescriptor, row: EntityRow, now: Date = .now, showsPath: Bool = true)
        -> String?
    {
        let crumbs = (row.raw["breadcrumb"]?.arrayValue ?? []).compactMap { $0["name"]?.stringValue }
        let when = descriptor.presentation.heroWhen.flatMap { when -> String? in
            guard let field = descriptor.field(when.field),
                let value = EntityFieldValue.text(in: row.raw, field: field, surface: "detail")
            else { return nil }
            let future =
                when.futureLabel != nil
                && field.surfaceValue(in: row.raw, surface: "detail")?.stringValue.map {
                    isAfterHouseholdToday($0, now: now)
                } == true
            let label = (future ? when.futureLabel : nil) ?? when.label ?? field.label
            return "\(label) \(value)"
        }
        if !showsPath { return when }
        let parts = [crumbs.isEmpty ? nil : crumbs.joined(separator: " › "), when].compactMap { $0 }
        if !parts.isEmpty { return parts.joined(separator: " · ") }
        let renderedHeaderLines: Set<String> = Set(
            descriptor.presentation.detailLines.compactMap { line -> String? in
                guard let field = descriptor.field(line.field),
                    let value = EntityFieldValue.text(in: row.raw, field: field, surface: "detail")
                else { return nil }
                return value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            }
        )
        func addsContext(_ value: String) -> Bool {
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            return !trimmed.isEmpty
                && trimmed.caseInsensitiveCompare(row.title) != .orderedSame
                && !renderedHeaderLines.contains(trimmed.lowercased())
        }
        return row.subtitle.flatMap { addsContext($0) ? $0 : nil }
            ?? descriptor.presentation.summaryFieldKeys.lazy.compactMap { key in
                descriptor.field(key).flatMap {
                    EntityFieldValue.text(in: row.raw, field: $0, surface: "detail")
                }
            }.first(where: addsContext)
    }

    /// A plain date (`2026-12-07`) or an instant, compared as a household calendar day.
    static func isAfterHouseholdToday(_ value: String, now: Date) -> Bool {
        let day: String
        if value.count == 10 {
            day = value
        } else if let instant = RunFieldPresentation.parseISO8601(value) {
            day = HouseholdDay.string(for: instant)
        } else {
            return false
        }
        return HouseholdDay.isFuture(day, relativeTo: now)
    }
}

/// Why this image remains available to pointer and accessibility interaction.
private struct ImageChainEntry: ViewModifier {
    let enabled: Bool
    @Binding var isPresented: Bool
    func body(content: Content) -> some View {
        if enabled {
            content.contextMenu {
                Button("Why this image", systemImage: CubbyIcon.photos.systemName) { isPresented = true }
            }.accessibilityAction(named: Text("Why this image")) { isPresented = true }
        } else {
            content
        }
    }
}

// MARK: - Fields

/// Shared visibility rules for whether a record field carries displayable detail content, used
/// by both `RecordPageLoadStore` (section planning) and `FieldsSectionView` (row rendering).
@MainActor
enum DetailFieldVisibility {
    static func displayText(
        for field: FieldDescriptor,
        in row: EntityRow,
        summary: Bool = false
    ) -> String? {
        let envelope = FieldEnvelope.of(row.raw, field: field)
        let value =
            FieldEnvelopePresentation.allocatedReferenceLabel(
                in: row.raw, field: field, naming: ReferenceTitleStore.shared.name)
            ?? EntityFieldValue.text(in: row.raw, field: field, surface: "detail")
            ?? envelope?.visibleEmptyLabel(field: field)
        if summary, value == nil,
            FieldEnvelopePresentation.readValue(in: row.raw, field: field, surface: "detail") == .null
        {
            return "Unknown"
        }
        guard let value else { return nil }
        return value.trimmingCharacters(in: .whitespacesAndNewlines)
            .localizedCaseInsensitiveCompare("Not recorded") == .orderedSame ? nil : value
    }

    /// A product can keep its own shade without naming a color.
    static func hasProductColor(
        descriptor: EntityDescriptor,
        in row: EntityRow,
        summary: Bool = false
    ) -> Bool {
        ProductColorOut.storedKeys.union(["color"])
            .contains { key in
                descriptor.field(key).flatMap { displayText(for: $0, in: row, summary: summary) } != nil
            }
    }

    static func hasDisplayableContent(
        field: FieldDescriptor,
        descriptor: EntityDescriptor,
        in row: EntityRow,
        summary: Bool = false
    ) -> Bool {
        if descriptor.key == .usdaFood {
            guard let value = row.raw[field.key], value != .null else { return false }
            return value.arrayValue?.isEmpty != true
        }
        if field.displayApplicabilityRefusal(in: row.raw) != nil { return true }
        if NativePresentationCoverage.detailHandoff(field) != nil { return true }
        if field.detailRenderer == .productColor {
            return hasProductColor(descriptor: descriptor, in: row, summary: summary)
        }
        if field.detailRenderer == .recipeSource {
            return RecipeSourcePresentation.parse(row.raw.recordValue(field.key)) != nil
        }
        if field.detailRenderer == .runPurchase {
            return RunFieldPresentation.purchaseRef(in: row.raw) != nil
        }
        if field.detailRenderer == .runStartedBy {
            return RunFieldPresentation.startedByPartyRef(in: row.raw) != nil
                || RunFieldPresentation.startedByText(in: row.raw) != nil
        }
        if field.detailRenderer == .runWallTime {
            return RunFieldPresentation.isActive(in: row.raw)
                || displayText(for: field, in: row, summary: summary) != nil
        }
        if field.detailRenderer == .runAiCost {
            return RunFieldPresentation.hasAiCost(in: row.raw)
        }
        if field.itemsPath != nil {
            return !field.detailItems(in: row.raw).isEmpty
        }
        if field.reference?.multiple == true,
            field.surfaceValue(in: row.raw, surface: "detail")?.arrayValue?.isEmpty == true
        {
            return false
        }
        return EntityFieldValue.reference(in: row.raw, field: field) != nil
            || displayText(for: field, in: row, summary: summary) != nil
    }
}

/// The `fields` section: one `LabeledContent` per declared key that carries a value. A
/// `reference` field links to its target (showing the projected name); an `identifier` is mono.
struct FieldsSectionView: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let keys: [String]
    var summary = false
    /// When true (planner-driven sections), `keys` is already owned by this section and skips
    /// legacy `summaryFieldKeys` / `headerFieldKeys` subtraction.
    var exactKeys = false
    /// Optional slice of `visibleFields` (used on iPhone to split the first 4 facts above
    /// "All details" from the remainder inside it).
    var rowSlice: Range<Int>? = nil
    /// Whether to show the folded "N not recorded" disclosure after visible rows.
    var showsUnrecordedSummary = true
    /// Whether to show decorative per-field label icons (false in side-column fact cards).
    var showsFieldIcons = true
    /// Open quality checks keyed by field key so missing facts show once in their own row.
    var missingFieldChecks: [String: DetailQualityModel.Check] = [:]
    @Environment(AppModel.self) private var appModel
    @Environment(\.detailInlineEdit) private var inlineEditEnabled
    @State private var resolutionReview: ResolutionActionRequest?
    @State private var inlineSession: InlineEditSession?

    var hasVisibleRows: Bool { !visibleFields.isEmpty }

    /// Recorded text too long to read in a narrow facts column. Text the page already leads with
    /// as its title stays where it is.
    var longProseFields: [FieldDescriptor] {
        visibleFields.filter { field in
            guard field.kind != .identifier, field.reference == nil, field.itemsPath == nil,
                let value = displayText(field),
                externalURL(field, value: value) == nil
            else { return false }
            return isLongProse(value) && value != row.title
        }
    }

    private var displayedRows: [FieldDescriptor] {
        let all = visibleFields
        guard let rowSlice else { return all }
        let lower = max(0, min(rowSlice.lowerBound, all.count))
        let upper = max(lower, min(rowSlice.upperBound, all.count))
        return Array(all[lower..<upper])
    }

    var body: some View {
        let rows = displayedRows
        Group {
            if exactKeys {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(rows.enumerated()), id: \.element.key) { index, field in
                        if index > 0 {
                            Separator()
                        }
                        fieldRowWithResolutionActions(field)
                            .font(.subheadline)
                            .fixedSize(horizontal: false, vertical: true)
                            // A record pill already brings its own touch target.
                            .padding(.vertical, drawsRecordPill(field) ? 0 : CubbyTokens.Space.sm)
                            .navigationLinkIndicatorVisibility(.hidden)
                    }
                }
                .environment(\.showsFieldLabelIcons, showsFieldIcons)
            } else {
                ForEach(rows, id: \.key) { field in
                    if isCompact(field) {
                        // Each field needs its own Form cell: a shared cell routes adjacent
                        // context menus through the first field's menu host.
                        dossierField(field)
                            .font(.subheadline)
                            .navigationLinkIndicatorVisibility(.hidden)
                            .listRowInsets(
                                EdgeInsets(
                                    top: 0, leading: CubbyTokens.Space.md,
                                    bottom: 0, trailing: CubbyTokens.Space.md))
                    } else {
                        fieldRowWithResolutionActions(field)
                    }
                }
            }
        }
        .sheet(item: $resolutionReview) { review in
            EntityEditorSheet(
                key: descriptor.key, mode: .update(id: row.id), original: row.raw,
                resolutionAction: review,
                onSaved: { _ in
                    appModel.recordEntityMutation(keys: [descriptor.key])
                })
        }
        if rowSlice == nil, visibleFields.isEmpty {
            Text("Nothing recorded").foregroundStyle(.secondary)
                .preference(key: DetailSectionEmpty.self, value: true)
        } else if !summary, showsUnrecordedSummary {
            let shown = Set(visibleFields.map(\.key))
            let unrecorded = candidateFields.filter { !shown.contains($0.key) }
            if !unrecorded.isEmpty {
                // Fields without a value fold into one line rather than a row of dashes each.
                DisclosureGroup("\(unrecorded.count) not recorded") {
                    Text(unrecorded.map(\.label).joined(separator: ", "))
                        .font(.subheadline).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }
        }
    }

    private func drawsRecordPill(_ field: FieldDescriptor) -> Bool {
        switch field.detailRenderer {
        case .runStartedBy: RunFieldPresentation.startedByPartyRef(in: row.raw) != nil
        case .runPurchase: RunFieldPresentation.purchaseRef(in: row.raw) != nil
        default:
            field.reference?.multiple != true
                && EntityFieldValue.resolvedItems(in: row.raw, field: field, surface: "detail") == nil
                && EntityFieldValue.reference(in: row.raw, field: field) != nil
        }
    }

    private func isCompact(_ field: FieldDescriptor) -> Bool {
        field.itemsPath == nil && field.controlKind != .textarea
            && field.detailRenderer != .expenseSpendingCategory
            && !ExpenseProjectField.applies(to: row, field: field)
            && field.detailRenderer != .spendingCategorySummary
            && field.detailRenderer != .recipeSource
    }

    @ViewBuilder
    private func dossierField(_ field: FieldDescriptor) -> some View {
        fieldRowWithResolutionActions(field)
            .frame(minHeight: isInteractive(field) ? CubbyTokens.touchTarget : 34)
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func fieldRowWithResolutionActions(_ field: FieldDescriptor) -> some View {
        if let session = inlineSession, session.field.key == field.key {
            InlineFieldEditor(session: session) { finishEditing(session) }
        } else {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    fieldRow(field)
                        .labeledContentStyle(DetailFieldContentStyle())
                    FieldValueStatus(raw: row.raw, field: field)
                }
                FieldProvenanceCaption(raw: row.raw, field: field)
                if exactKeys && descriptor.key == .product && field.key == "owners" {
                    ProductOwnerEditor(productID: ProductCode(row.id))
                        .padding(.top, CubbyTokens.Space.xs)
                }
                if !summary, field.detailRenderer == .productColor, hasProductColor {
                    ProductColorField(productID: ProductCode(row.id))
                }
            }
            .frame(
                minHeight: isInteractive(field)
                    ? CubbyTokens.touchTarget : (exactKeys ? 24 : listRowMinimumHeight)
            )
            .modifier(inlineEntry(field))
            .modifier(
                FieldExplanationPresenter(
                    field: field, subject: EntityRef(entity: descriptor.key, id: row.id),
                    menuActions: AnyView(resolutionActions(field))))
        }
    }

    // MARK: Inline edit and suggestions

    /// A simple field edits in place on a record detail; summary cells and other hosts stay
    /// read-only, as does a field the record refuses or only web edits.
    private func editsInline(_ field: FieldDescriptor) -> Bool {
        inlineEditEnabled && !summary && field.editsInline(on: descriptor.key)
            && row.allowsOrdinaryEdit(of: field.key)
            && field.applicabilityRefusal(in: row.raw) == nil
            && NativePresentationCoverage.detailHandoff(field) == nil
    }

    /// A value that is itself a link (a reference, an external URL) keeps the tap for the link and
    /// edits from the row's menu.
    private func valueIsLink(_ field: FieldDescriptor) -> Bool {
        EntityFieldValue.reference(in: row.raw, field: field) != nil || externalLinkValue(field)
    }

    private func externalLinkValue(_ field: FieldDescriptor) -> Bool {
        displayText(field).flatMap { externalURL(field, value: $0) } != nil
    }

    private func inlineEntry(_ field: FieldDescriptor) -> InlineEditEntry {
        InlineEditEntry(
            enabled: editsInline(field), tapEdits: !valueIsLink(field), label: field.label
        ) { beginEditing(field) }
    }

    private func beginEditing(_ field: FieldDescriptor) {
        guard editsInline(field), appModel.phase == .signedIn else { return }
        inlineSession = InlineEditSession(
            field: field, row: row, descriptor: descriptor, appModel: appModel)
    }

    /// A save that outlives its row finishes late; it must not close another field's editor.
    private func finishEditing(_ session: InlineEditSession) {
        if inlineSession === session { inlineSession = nil }
    }

    private var listRowMinimumHeight: CGFloat {
        #if os(iOS)
            30
        #else
            20
        #endif
    }

    @ViewBuilder
    private func resolutionActions(_ field: FieldDescriptor) -> some View {
        if editsInline(field) {
            Button("Edit \(field.label)", systemImage: CubbyIcon.edit.systemName) { beginEditing(field) }
                .accessibilityIdentifier("detail.\(descriptor.key.rawValue).\(field.key).edit")
        }
        if field.applicabilityRefusal(in: row.raw) == nil,
            let envelope = FieldEnvelope.of(row.raw, field: field),
            descriptor.key.nativeActions.contains(.update)
        {
            ForEach(envelope.actions(field: field)) { action in
                Button(action.label, systemImage: action.icon.systemName) {
                    resolutionReview = ResolutionActionRequest(field: field.key, kind: action.kind)
                }
                .accessibilityIdentifier(
                    "detail.\(descriptor.key.rawValue).\(field.key).resolution.\(action.kind.rawValue)"
                )
            }
        }
        // The row owns the context menu, so a single reference's Open/Copy/Share join it here.
        if let reference = EntityFieldValue.reference(in: row.raw, field: field) {
            Section { RecordReferenceMenuItems(ref: RecordReference(reference)) }
        }
    }

    private func isInteractive(_ field: FieldDescriptor) -> Bool {
        guard field.displayApplicabilityRefusal(in: row.raw) == nil else { return false }
        return editsInline(field) || field.reference != nil || field.detailRenderer == .recipeSource
            || field.format == "external-link"
            || FieldEnvelope.of(row.raw, field: field)?.isInherited == true
    }

    private func inapplicableValue(_ field: FieldDescriptor, reason: String) -> some View {
        Text("—").foregroundStyle(.tertiary)
            .help(reason)
            .focusable()
            .accessibilityLabel("\(field.label): Not applicable. \(reason)")
    }

    private func displayText(_ field: FieldDescriptor) -> String? {
        DetailFieldVisibility.displayText(for: field, in: row, summary: summary)
    }

    private func externalURL(_ field: FieldDescriptor, value: String) -> URL? {
        guard field.format == "external-link", let url = URL(string: value),
            ["http", "https"].contains(url.scheme?.lowercased() ?? "")
        else { return nil }
        return url
    }

    private var candidateFields: [FieldDescriptor] {
        if exactKeys {
            return keys.filter { !isShownByColorSlot($0) }.compactMap { descriptor.field($0) }
        }
        // The hero, header and summary have their own slots.
        let placed =
            summary
            ? descriptor.headerFieldKeys
            : Set(descriptor.presentation.summaryFieldKeys).union(descriptor.headerFieldKeys)
        return keys.compactMap { key in
            guard key != descriptor.titleField, key != "id", !placed.contains(key) else { return nil }
            return descriptor.field(key)
        }
    }

    private func isShownByColorSlot(_ key: String) -> Bool {
        descriptor.key == .product && ProductColorOut.storedKeys.contains(key)
            && missingFieldChecks[key] == nil
    }

    /// A product can keep its own shade without naming a color.
    private var hasProductColor: Bool {
        DetailFieldVisibility.hasProductColor(descriptor: descriptor, in: row, summary: summary)
    }

    var visibleFields: [FieldDescriptor] {
        candidateFields.filter { field in
            if exactKeys && descriptor.key == .product && field.key == "owners" { return true }
            if missingFieldChecks[field.key] != nil { return true }
            if ExpenseProjectField.applies(to: row, field: field)
                || field.detailRenderer == .expenseSpendingCategory
                || field.detailRenderer == .spendingCategorySummary
            {
                return true
            }
            return DetailFieldVisibility.hasDisplayableContent(
                field: field, descriptor: descriptor, in: row, summary: summary)
        }
    }

    @ViewBuilder
    private func fieldRow(_ field: FieldDescriptor) -> some View {
        if let handoff = NativePresentationCoverage.detailHandoff(field) {
            LabeledContent {
                OpenOnWebButton(target: handoff.target(key: descriptor.key, id: row.id), label: handoff.label)
            } label: {
                if showsFieldIcons {
                    AttributeLabel(field.label, icon: field.icon)
                } else {
                    Text(field.label)
                }
            }
        } else if let reason = field.displayApplicabilityRefusal(in: row.raw) {
            LabeledContent {
                inapplicableValue(field, reason: reason)
            } label: {
                if showsFieldIcons {
                    AttributeLabel(field.label, icon: field.icon)
                } else {
                    Text(field.label)
                }
            }
        } else if field.reference?.multiple == true {
            RecordReferenceList(
                field: field, row: row, subject: EntityRef(entity: descriptor.key, id: row.id))
        } else if field.itemsPath != nil {
            DetailDisplayRows(field: field, rows: field.detailItems(in: row.raw))
        } else if field.detailRenderer == .productExternalIds {
            let identifiers = IdentifierPresentation.grouped(
                field.surfaceValue(in: row.raw, surface: "detail") ?? .null)
            LabeledContent {
                VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                    ForEach(identifiers.stableKeyed(by: \.text)) { entry in
                        let identifier = entry.value
                        if let url = identifier.url {
                            Link(identifier.text, destination: url)
                                .font(.cubbyBody)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(minHeight: CubbyTokens.touchTarget)
                        } else {
                            Text(identifier.text)
                                .font(.cubbyBody)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            } label: {
                if showsFieldIcons {
                    AttributeLabel(field.label, icon: field.icon)
                } else {
                    Text(field.label)
                }
            }
        } else if field.detailRenderer == .spendingCategorySummary {
            if let value = FieldEnvelope.of(row.raw, field: field)?.effectiveValue {
                if let summary = try? value.decoded(SpendingCategorySummary.self) {
                    SpendingCategorySummaryView(
                        summary: summary, contextOnly: descriptor.key == .financialTransaction)
                } else {
                    LabeledContent {
                        Text(
                            UnsupportedNativeResponse(context: "spending category summary", raw: value)
                                .localizedDescription
                        )
                        .font(.caption).textSelection(.enabled)
                    } label: {
                        AttributeLabel(field.label, icon: field.icon)
                    }
                }
            }
        } else if ExpenseProjectField.applies(to: row, field: field) {
            LabeledContent {
                ExpenseProjectField(row: row)
            } label: {
                FieldExplanationLabel(
                    field: field, subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            }
        } else if field.detailRenderer == .expenseSpendingCategory {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                LabeledContent {
                    ExpenseCategoryField(row: row)
                } label: {
                    FieldExplanationLabel(
                        field: field, subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
                }
                SpendingImpactReview(expense: row).id(row.id)
            }
        } else if field.detailRenderer == .recipeSource,
            let source = RecipeSourcePresentation.parse(row.raw.recordValue(field.key))
        {
            recipeSourceRow(field, source: source)
        } else if field.detailRenderer == .runStartedBy {
            LabeledContent {
                if let partyRef = RunFieldPresentation.startedByPartyRef(in: row.raw) {
                    RecordReferenceLink(
                        ref: partyRef, style: .field, alignment: .trailing, hasMenu: false)
                } else if let name = RunFieldPresentation.startedByText(in: row.raw) {
                    Text(name)
                        .font(.cubbyBody)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .multilineTextAlignment(.trailing)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } label: {
                FieldExplanationLabel(
                    field: field,
                    subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            }
        } else if field.detailRenderer == .runPurchase,
            let purchaseRef = RunFieldPresentation.purchaseRef(in: row.raw)
        {
            LabeledContent {
                RecordReferenceLink(
                    ref: purchaseRef, style: .field, alignment: .trailing, hasMenu: false)
            } label: {
                FieldExplanationLabel(
                    field: field,
                    subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            }
        } else if field.detailRenderer == .runWallTime {
            LabeledContent {
                RunLiveWallTimeText(
                    row: row, font: .cubbyBody, color: CubbyTokens.graphiteSecondary)
            } label: {
                FieldExplanationLabel(
                    field: field,
                    subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            }
        } else if field.detailRenderer == .runAiCost {
            LabeledContent {
                Text(RunFieldPresentation.aiCostLabel(in: row.raw))
                    .font(.cubbyBody.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(1)
            } label: {
                FieldExplanationLabel(
                    field: field,
                    subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            }
        } else if let items = EntityFieldValue.resolvedItems(in: row.raw, field: field, surface: "detail") {
            ResolvedListRows(
                field: field, subject: EntityRef(entity: descriptor.key, id: row.id), items: items)
        } else if let reference = EntityFieldValue.reference(in: row.raw, field: field) {
            LabeledContent {
                RecordReferenceLink(
                    ref: RecordReference(reference), style: .field, showsMark: reference.emoji != nil,
                    alignment: .trailing,
                    hasMenu: false)
            } label: {
                FieldExplanationLabel(
                    field: field,
                    subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            }
        } else if let value = displayText(field), isProse(field, value: value) {
            proseRow(field, value: value)
        } else if let value = displayText(field) {
            LabeledContent {
                VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                        if let url = externalURL(field, value: value) {
                            Link(value, destination: url)
                                .foregroundStyle(.tint)
                                .multilineTextAlignment(.trailing)
                        } else if let option = EntityFieldValue.option(
                            in: row.raw, field: field, surface: "detail"),
                            let chip = StatusPill(text: value, option: option)
                        {
                            chip.textSelection(.enabled)
                        } else if let date = EntityFieldValue.dateValue(
                            in: row.raw, field: field, surface: "detail")
                        {
                            DateDisplay(date, compact: true)
                                .textSelection(.enabled)
                                .multilineTextAlignment(.trailing)
                                .foregroundStyle(.secondary)
                        } else {
                            Text(value)
                                .font(field.kind == .identifier ? .cubbyCode : .subheadline)
                                .textSelection(.enabled)
                                .multilineTextAlignment(.trailing)
                                .lineLimit(nil)
                                .fixedSize(horizontal: false, vertical: true)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                // The marker reads as part of the value, not as a separate VoiceOver stop.
                .accessibilityElement(children: .combine)
            } label: {
                FieldExplanationLabel(
                    field: field,
                    subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            }
        } else if let gap = missingFieldChecks[field.key] {
            LabeledContent {
                Label("Missing", icon: .warning)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CubbyTokens.warningInk)
                    .help(gap.detail)
                    .accessibilityLabel("\(field.label): Missing. \(gap.detail)")
            } label: {
                FieldExplanationLabel(
                    field: field,
                    subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            }
        } else if field.detailRenderer == .productColor, hasProductColor {
            LabeledContent {
                Text("No name").foregroundStyle(.secondary)
            } label: {
                FieldExplanationLabel(
                    field: field,
                    subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            }
        }
    }

    /// Notes and other long text read as a paragraph under their label: trailing-aligned in a
    /// value column, prose wrapped into a narrow ragged-left block or truncated.
    private func isProse(_ field: FieldDescriptor, value: String) -> Bool {
        guard field.kind != .identifier, externalURL(field, value: value) == nil else { return false }
        return field.controlKind == .textarea || isLongProse(value)
    }

    private func isLongProse(_ value: String) -> Bool { value.count > 80 || value.contains("\n") }

    private func proseRow(_ field: FieldDescriptor, value: String) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            FieldExplanationLabel(
                field: field, subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
            Text(value)
                .font(.body)
                .foregroundStyle(CubbyTokens.foreground)
                .textSelection(.enabled)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func recipeSourceRow(
        _ field: FieldDescriptor, source: RecipeSourcePresentation
    ) -> some View {
        LabeledContent {
            switch source {
            case .book(let title, let cookbookID):
                if let cookbookID {
                    RecordReferenceLink(
                        ref: RecordReference(entity: .cookbook, id: cookbookID, title: title),
                        style: .field,
                        showsMark: true,
                        alignment: .trailing, hasMenu: false)
                } else {
                    Label(title, icon: .cookbook)
                }
            case .external(let host, let url):
                Link(destination: url) {
                    Label(host, icon: .externalLink)
                }
            }
        } label: {
            FieldExplanationLabel(
                field: field,
                subject: EntityRef(entity: descriptor.key, id: row.id), raw: row.raw)
        }
    }
}

/// Tap (Mac: double-click) a simple field's row to edit it in place; a focused row edits on Return,
/// and VoiceOver gets an Edit action. A row whose value is a link offers Edit from its menu instead.
struct InlineEditEntry: ViewModifier {
    let enabled: Bool
    let tapEdits: Bool
    let label: String
    let begin: () -> Void

    func body(content: Content) -> some View {
        if enabled {
            if tapEdits {
                content
                    .contentShape(Rectangle())
                    #if os(macOS)
                        .onTapGesture(count: 2, perform: begin)
                    #else
                        .onTapGesture(perform: begin)
                    #endif
                    .focusable()
                    .onKeyPress(.return) {
                        begin()
                        return .handled
                    }
                    .accessibilityAddTraits(.isButton)
                    .accessibilityHint("Edits \(label)")
                    .accessibilityAction(named: Text("Edit \(label)"), begin)
            } else {
                content.accessibilityAction(named: Text("Edit \(label)"), begin)
            }
        } else {
            content
        }
    }
}

// MARK: - Journal

/// One journal entry: title, observed day, kind chip, note, and the entry's own-photo strip.
struct EntityJournalEntryRow: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var columns: [String]? = nil
    var contextFields: Set<String> = []
    @Environment(AppModel.self) private var appModel
    @State private var selectedPhoto: Selection?
    private struct Selection: Identifiable { let id: String }

    private var pendingPhotos: [PendingLocalPhoto] {
        appModel.pendingLocalPhotos(for: descriptor.key, id: row.id)
    }

    /// Own photos ONLY — never append borrowed location, plant, or catalog photos to journal rows.
    private var ownPhotos: [PhotoAttachment] {
        let observedDate = row.raw["observedOn"]?.stringValue ?? row.raw["date"]?.stringValue
        let kindLabel = descriptor.recordKind(in: row.raw)?.label ?? "Own"
        let media = row.displayMedia
        var result: [PhotoAttachment] = []
        for image in media.gallery where image.isOwn(forSubjectID: row.id) {
            guard let url = image.resolvedURL(surface: .strip, entityKind: descriptor.key) else {
                continue
            }
            result.append(
                PhotoAttachment(
                    id: image.id.rawValue,
                    filename: row.title,
                    source: .remote(url),
                    imageID: image.id.rawValue,
                    originalURL: image.originalURL ?? url,
                    transparentURL: image.transparentURL,
                    isCover: media.isCover(image),
                    isBorrowed: false,
                    ownerEntity: descriptor.key,
                    ownerID: row.id,
                    ownerLabel: kindLabel,
                    capturedAt: image.resolvedObservedAt ?? observedDate,
                    cameraLabel: image.resolvedCaptureDeviceLabel,
                    subjectEntity: descriptor.key,
                    subjectID: row.id,
                    useOriginal: image.prefersOriginalOverCutout))
        }
        for pending in pendingPhotos {
            result.append(
                PhotoAttachment(
                    id: "pending-\(pending.id)",
                    filename: row.title,
                    source: .local(pending.image),
                    status: pending.statusLabel,
                    isCover: result.isEmpty && !media.isCoverDisabled,
                    isBorrowed: false,
                    ownerLabel: kindLabel,
                    capturedAt: observedDate,
                    subjectEntity: descriptor.key,
                    subjectID: row.id))
        }
        return result
    }

    var body: some View {
        let photos = ownPhotos
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            NavigationLink(value: Route.entityDetail(descriptor.key, id: row.id)) {
                EntityRowView(
                    key: descriptor.key,
                    row: row,
                    columns: columns,
                    contextFields: contextFields,
                    showsLeadingImage: photos.isEmpty)
            }
            .buttonStyle(.plain)
            .navigationLinkIndicatorVisibility(.hidden)

            if let note = row.raw["notes"]?.stringValue, !note.isEmpty {
                Text(note).font(.cubbyBody).fixedSize(horizontal: false, vertical: true)
            }
            if let amount = row.raw["harvestAmount"]?.stringValue, !amount.isEmpty {
                Text("Harvest: \(amount)").font(.cubbyLabel)
            }
            if !photos.isEmpty {
                ScrollView(.horizontal) {
                    HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                        ForEach(photos) { photo in
                            Button {
                                selectedPhoto = Selection(id: photo.id)
                            } label: {
                                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                    journalTile(photo)
                                        .overlay(alignment: .topLeading) {
                                            if photo.isCover {
                                                PhotoCornerPill(text: "Cover", prominent: true).padding(
                                                    CubbyTokens.Space.xs)
                                            }
                                        }
                                    PhotoMetadataFooter(
                                        primary: photo.primaryMetadataLine,
                                        secondary: photo.secondaryMetadataLine)
                                }
                                .frame(width: 104, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Preview \(photo.filename)")
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .photoPreviewPresentation(item: $selectedPhoto) { selection in
                    PhotoViewer(photos: photos, selectedID: selection.id)
                }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    @ViewBuilder
    private func journalTile(_ photo: PhotoAttachment) -> some View {
        switch photo.source {
        case .local(let image):
            MediaCover(
                url: nil, localImage: image, width: 104, height: 92, contentMode: .fill, isUploading: true)
        case .remote(let url):
            MediaCover(url: url, width: 104, height: 92, contentMode: .fill)
        }
    }
}

private struct DetailFieldContentStyle: LabeledContentStyle {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func makeBody(configuration: Configuration) -> some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                configuration.label
                configuration.content
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .combine)
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.md) {
                    configuration.label
                        .fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    configuration.content
                        .multilineTextAlignment(.trailing)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    configuration.label
                    configuration.content
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
        }
    }
}

// MARK: - Raw record

/// A field's server-composed display rows (`display.itemsPath`): the title, second line, and
/// trailing figure are the server's words; a row that names a record opens it.
struct DetailDisplayRows: View {
    let field: FieldDescriptor
    let rows: [DetailDisplayRow]

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            AttributeLabel(field.label, icon: field.icon).font(.cubbyLabel)
            ForEach(rows.stableKeyed { "\($0.entity?.rawValue ?? ""):\($0.id ?? ""):\($0.title)" }) { entry in
                let item = entry.value
                if let entity = item.entity, let id = item.id {
                    NavigationLink(value: Route.entityDetail(entity, id: id)) { content(item) }
                } else {
                    content(item)
                }
            }
        }
    }

    private func content(_ item: DetailDisplayRow) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(item.title)
                if let subtitle = item.subtitle, !subtitle.isEmpty {
                    Text(subtitle).font(.cubbyLabel).foregroundStyle(.secondary)
                }
            }
            if let trailing = item.trailing, !trailing.isEmpty {
                Spacer(minLength: 0)
                Text(trailing).font(.cubbyLabel).foregroundStyle(.secondary)
                    .multilineTextAlignment(.trailing)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// Bounded reference presentation and its scoped browse link share the declaration.
/// A `resolvedList` value on a detail page (a Product's owners), as one `LabeledContent` row like
/// a single reference: the label leading, each item trailing as a link to the record it names. An
/// item that is only inherited carries the shared marker.
private struct ResolvedListRows: View {
    let field: FieldDescriptor
    let subject: EntityRef
    let items: [EntityFieldValue.ResolvedItem]

    var body: some View {
        LabeledContent {
            VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                if items.isEmpty, let emptyLabel = field.emptyLabel {
                    Text(emptyLabel).foregroundStyle(.secondary)
                }
                ForEach(
                    items.stableKeyed {
                        "\($0.reference?.entity.rawValue ?? ""):\($0.reference?.id ?? ""):\($0.label)"
                    }
                ) { entry in
                    let item = entry.value
                    if let reference = item.reference {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            RecordReferenceLink(
                                ref: RecordReference(
                                    entity: reference.entity, id: reference.id, title: item.label),
                                style: .field, alignment: .trailing, hasMenu: false)
                            if item.inherited { InheritedMarker() }
                        }
                    } else {
                        label(item)
                    }
                }
            }
        } label: {
            FieldExplanationLabel(field: field, subject: subject)
        }
    }

    private func label(_ item: EntityFieldValue.ResolvedItem) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            Text(item.label).multilineTextAlignment(.trailing).fixedSize(horizontal: false, vertical: true)
                .foregroundStyle(
                    item.inherited ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
            if item.inherited { InheritedMarker() }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct RecordReferenceList: View {
    let field: FieldDescriptor
    let row: EntityRow
    let subject: EntityRef
    @State private var expanded = false
    private var items: [JSONValue] { row.raw[field.readKey ?? field.key]?.arrayValue ?? [] }
    private var target: EntityKey? { field.reference?.entity }
    private var filters: EntityFilterState {
        var result = EntityFilterState()
        guard let target else { return result }
        for binding in field.reference?.scope ?? [] {
            if let descriptor = EntityCatalog[target].filters.first(where: {
                $0.wire.names.contains(binding.targetField) || $0.columnId == binding.targetField
            }),
                let value = row.raw[binding.sourceField]?.stringValue, let name = descriptor.wire.names.first
            {
                result.set([value], for: name)
            }
        }
        return result
    }
    /// One `LabeledContent` row, like a single reference: the label leading, the linked records
    /// trailing, then the show-more and View all links.
    var body: some View {
        if let target {
            LabeledContent {
                VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                    let limit = expanded ? items.count : field.referencePreviewLimit ?? items.count
                    let shown = Array(items.prefix(limit))
                    ForEach(
                        shown.stableKeyed { $0["id"]?.stringValue ?? $0.stringValue ?? "" }
                    ) { entry in
                        let item = entry.value
                        if let id = item["id"]?.stringValue ?? item.stringValue {
                            let emoji = item["emoji"]?.stringValue
                            RecordReferenceLink(
                                ref: RecordReference(
                                    entity: target, id: id, title: item["name"]?.stringValue, emoji: emoji),
                                style: .field, showsMark: emoji != nil, alignment: .trailing, hasMenu: false
                            )
                            .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    if let limit = field.referencePreviewLimit, items.count > limit {
                        Button(expanded ? "Show less" : "+\(items.count - limit) more") { expanded.toggle() }
                            .buttonStyle(.plain)
                            .frame(minHeight: CubbyTokens.touchTarget)
                    }
                    if !filters.isEmpty {
                        NavigationLink(value: Route.entityList(target, filters: filters)) {
                            Text("View all").foregroundStyle(.tint)
                        }
                        .buttonStyle(.plain)
                        .frame(minHeight: CubbyTokens.touchTarget)
                    }
                }
            } label: {
                FieldExplanationLabel(field: field, subject: subject)
            }
        }
    }
}
