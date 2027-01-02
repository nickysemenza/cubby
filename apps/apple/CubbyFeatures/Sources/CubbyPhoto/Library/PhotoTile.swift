import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// One grid photo. Value inputs only, compared with `==`, so a parent re-render redraws a tile
/// only when its own photo, selection number, badge inputs or size changed. Its match state is
/// read from the photo's own `PhotoGridCellStateBox`, so a scan batch redraws only the photos it
/// touched. Actions go to the environment's `PhotoGridActions`; no per-tile closures.
struct PhotoTile: View, Equatable {
    let item: PhotoGridAssetItem
    let box: PhotoGridCellStateBox
    let library: PhotoLibraryStore
    let pixelSize: Int
    let selection: Int?
    let dimsInCubby: Bool
    let targetShortcode: String?
    let isUploading: Bool
    let developerOverlays: Bool

    @Environment(\.photoGridActions) private var actions
    @ScaledMetric(relativeTo: .caption) private var selectionSize = 22.0
    @State private var image: CGImage?
    @State private var failedLocal = false

    init(
        item: PhotoGridAssetItem, box: PhotoGridCellStateBox, library: PhotoLibraryStore, pixelSize: Int,
        selection: Int?, dimsInCubby: Bool, targetShortcode: String?, isUploading: Bool,
        developerOverlays: Bool
    ) {
        self.item = item
        self.box = box
        self.library = library
        self.pixelSize = pixelSize
        self.selection = selection
        self.dimsInCubby = dimsInCubby
        self.targetShortcode = targetShortcode
        self.isUploading = isUploading
        self.developerOverlays = developerOverlays
        // A decoded frame already in memory draws on the first pass, with no placeholder flash.
        _image = State(
            initialValue: library.cachedGridThumbnail(
                localIdentifier: item.id, modificationStamp: item.modificationStamp, pixelSize: pixelSize))
    }

    nonisolated static func == (lhs: PhotoTile, rhs: PhotoTile) -> Bool {
        lhs.item == rhs.item && lhs.box === rhs.box && lhs.library === rhs.library
            && lhs.pixelSize == rhs.pixelSize && lhs.selection == rhs.selection
            && lhs.dimsInCubby == rhs.dimsInCubby && lhs.targetShortcode == rhs.targetShortcode
            && lhs.isUploading == rhs.isUploading && lhs.developerOverlays == rhs.developerOverlays
    }

    private struct ThumbnailKey: Equatable {
        let id: String
        let stamp: TimeInterval
        let pixelSize: Int
    }

    var body: some View {
        let state = box.state
        let badge = state.badge(targetShortcode: targetShortcode, isUploading: isUploading)
        let categories = categoryLabels(state)
        let dimmed = dimsInCubby && badge.isImported
        Button {
            actions?.onTap(item.id)
        } label: {
            CubbyTokens.well
                .aspectRatio(1, contentMode: .fit)
                .overlay {
                    if let image {
                        Image(decorative: image, scale: 1)
                            .resizable()
                            .scaledToFill()
                            .saturation(dimmed ? 0.15 : 1)
                            .opacity(dimmed ? 0.55 : 1)
                    } else if failedLocal {
                        Image(.image)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                            .accessibilityHidden(true)
                    }
                }
                .clipped()
                .overlay {
                    if badge.isSuggestion {
                        Rectangle()
                            .strokeBorder(CubbyTokens.proposalBorder, lineWidth: 1)
                            .padding(1)  // token-ok: 1pt selection outline inset inside photo grid tile
                    }
                }
                .overlay(alignment: .bottomLeading) {
                    PhotoTileBadge(badge: badge).padding(CubbyTokens.Space.xs)
                }
                .overlay(alignment: .bottomTrailing) {
                    if developerOverlays, let ms = state.classifyMs {
                        DevOverlayText(
                            state.topLabel.map { "\(Int(ms))ms · \($0)" } ?? "\(Int(ms))ms", overMedia: true
                        )
                        .padding(CubbyTokens.Space.xs)
                    }
                }
                .overlay(alignment: .topLeading) {
                    if let first = categories.first {
                        Text(first)
                            .font(.caption2.weight(.semibold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                            .foregroundStyle(.white)
                            .padding(.horizontal, CubbyTokens.Space.xs)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .background(.black.opacity(0.68), in: .capsule)
                            .padding(CubbyTokens.Space.xs)
                            .padding(
                                .trailing,
                                selection == nil ? 0 : min(selectionSize, 36) + CubbyTokens.Space.xs)
                    }
                }
                .overlay(alignment: .topTrailing) {
                    if let selection { PhotoSelectionNumber(number: selection).padding(CubbyTokens.Space.xs) }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            PhotoTileMenu(
                id: item.id, creationDate: item.creationDate, isSelected: selection != nil,
                isAttach: targetShortcode != nil)
        } preview: {
            PhotoTileContextPreview(id: item.id, library: library, placeholder: image)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel(state: state, badge: badge, categories: categories))
        .accessibilityValue(selection.map { "Selected, \($0)" } ?? "")
        .accessibilityAddTraits(selection != nil ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier("photos.grid.tile")
        .onAppear { actions?.appeared(item.id) }
        .onDisappear { actions?.disappeared(item.id) }
        .task(id: ThumbnailKey(id: item.id, stamp: item.modificationStamp, pixelSize: pixelSize)) {
            // Keep the current frame while a sharper one loads; never blank a tile on reuse.
            failedLocal = false
            do {
                let frame = try await library.gridThumbnail(for: item, pixelSize: pixelSize) { degraded in
                    if image == nil { image = degraded }
                }
                image = frame
                failedLocal = false
            } catch {
                // Grid requests stay local; iCloud-only photos load when chosen or previewed.
                if !Task.isCancelled && image == nil { failedLocal = true }
            }
        }
    }

    private func categoryLabels(_ state: PhotoGridCellState) -> [String] {
        guard case .analysed(let keys) = state.analysis, !keys.isEmpty else { return [] }
        return PhotoImportCatalog.categories.filter { keys.contains($0.key) }.map(\.label)
    }

    private func accessibilityLabel(
        state: PhotoGridCellState, badge: PhotoGridBadge, categories: [String]
    ) -> String {
        let date = item.creationDate.map { DatePresentation.absolute($0) } ?? "Undated photo"
        let description = ([date] + categories).joined(separator: ", ")
        switch badge {
        case .possibleOnTarget: return "\(description), possible match on this record"
        case .suggested where targetShortcode != nil:
            let owners = state.strongOwnerShortcodes + state.possibleOwnerShortcodes
            let match = owners.isEmpty ? "Possible Cubby match" : "Possible match on another record"
            return "\(description), \(match)"
        case .uploading: return "\(description), uploading"
        case .fitsMeal: return "\(description), \(state.accessibilityStatus), on this month's meal shelf"
        default: return "\(description), \(state.accessibilityStatus)"
        }
    }
}

extension PhotoGridBadge {
    fileprivate var isSuggestion: Bool {
        switch self {
        case .suggested, .possibleOnTarget: true
        default: false
        }
    }

    fileprivate var isImported: Bool {
        if case .imported = self { return true }
        return false
    }
}

/// The selection order mark: a number in the interaction tint with a white ring, readable over
/// any photo.
struct PhotoSelectionNumber: View {
    let number: Int
    @ScaledMetric(relativeTo: .caption) private var size = 22.0

    var body: some View {
        let clampedSize = min(size, 36)
        Text(number, format: .number)
            .font(.caption.weight(.bold).monospacedDigit())
            .foregroundStyle(CubbyTokens.onInteraction)
            .minimumScaleFactor(0.6)
            .frame(width: clampedSize, height: clampedSize)
            .background(CubbyTokens.interaction, in: .circle)
            .overlay(Circle().strokeBorder(.white, lineWidth: 1.5))
            .accessibilityHidden(true)
    }
}

/// The bottom-leading match mark. Each state reads differently at a glance: nothing for a
/// checked photo with no match, a small dot while unchecked, a check for In Cubby (with the
/// owner count only when there is more than one), `?` for a possible match, a ring while
/// uploading, and a paperclip with a question mark for a possible match on the attach target.
struct PhotoTileBadge: View {
    let badge: PhotoGridBadge

    var body: some View {
        switch badge {
        case .none:
            EmptyView()
        case .unchecked:
            Circle()
                .fill(.white.opacity(0.9))
                .overlay(Circle().strokeBorder(.black.opacity(0.25), lineWidth: 0.5))
                .frame(width: 6, height: 6)
                .padding(CubbyTokens.Space.xs)
                .accessibilityHidden(true)
        case .imported(let ownerCount):
            capsule(fill: CubbyTokens.positive, foreground: CubbyTokens.onPositive) {
                Image(.check)
                if ownerCount > 1 { Text(ownerCount, format: .number).monospacedDigit() }
            }
        case .suggested:
            proposalCapsule { Image(.unknown) }
        case .uploading:
            capsule(fill: .black.opacity(0.55), foreground: .white) {
                LoadingIndicator.spinner(label: "Uploading photo", controlSize: .regular)
                    .progressViewStyle(.circular)
            }
            .controlSize(.mini)
            .tint(.white)
        case .possibleOnTarget:
            proposalCapsule {
                Image(.attachment)
                Image(.unknown)
            }
        case .fitsMeal:
            proposalCapsule { Image(entitySymbol(for: .meal)) }
        }
    }

    private func capsule(fill: Color, foreground: Color, @ViewBuilder content: () -> some View) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) { content() }
            .font(.caption2.weight(.semibold))
            .foregroundStyle(foreground)
            .padding(.horizontal, CubbyTokens.Space.xs)
            .frame(minHeight: 18)
            .background(fill, in: .capsule)
            .accessibilityHidden(true)
    }

    private func proposalCapsule(@ViewBuilder content: () -> some View) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) { content() }
            .font(.caption2.weight(.semibold))
            .foregroundStyle(CubbyTokens.foreground)
            .padding(.horizontal, CubbyTokens.Space.xs)
            .frame(minHeight: 18)
            .background(CubbyTokens.proposalSurface, in: .capsule)
            .overlay(Capsule().strokeBorder(CubbyTokens.proposalBorder, lineWidth: 1))
            .accessibilityHidden(true)
    }
}

/// The long-press menu. Built only when the menu opens, so owner names are looked up then and
/// never during grid scrolling.
private struct PhotoTileMenu: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.photoGridActions) private var actions
    @Environment(\.developerOverlays) private var developerOverlays
    let id: String
    let creationDate: Date?
    let isSelected: Bool
    let isAttach: Bool

    var body: some View {
        let owners = appModel.photoMatches.owners(for: id)
        Section {
            Button(
                isSelected ? "Deselect" : "Select",
                systemImage: (isSelected ? CubbyIcon.close : CubbyIcon.check).systemName
            ) {
                actions?.onTap(id)
            }
            Button("View", systemImage: CubbyIcon.show.systemName) { actions?.onPreview(id) }
        } header: {
            Text(creationDate.map { DatePresentation.absolute($0) } ?? "Undated photo")
        }
        if !owners.direct.isEmpty || !owners.possible.isEmpty {
            let uniqueOwners = Set(owners.direct + owners.possible).sorted { $0.shortcode < $1.shortcode }
            Section(isAttach || owners.direct.isEmpty ? "Possible Cubby matches" : "In Cubby") {
                ForEach(uniqueOwners, id: \.shortcode) { owner in
                    let icon =
                        EntityCatalog.descriptor(forShortcode: owner.shortcode).map {
                            entitySymbol(for: $0.key)
                        }
                        ?? CubbyIcon.open
                    Button("Open \(owner.label)", systemImage: icon.systemName) {
                        actions?.onOpenRecord(owner.shortcode)
                    }
                }
            }
        }
        if developerOverlays {
            Button("Inspect match", systemImage: CubbyIcon.debug.systemName) { actions?.onInspect(id) }
        }
    }
}

/// The long-press preview: the whole photo at screen size, loaded only when the menu opens.
private struct PhotoTileContextPreview: View {
    let id: String
    let library: PhotoLibraryStore
    let placeholder: CGImage?
    @State private var image: CGImage?

    var body: some View {
        Group {
            if let shown = image ?? placeholder {
                Image(decorative: shown, scale: 1).resizable().scaledToFit()
            } else {
                CubbyTokens.well.aspectRatio(1, contentMode: .fit)
            }
        }
        .frame(idealWidth: 360, idealHeight: 360)
        .task {
            guard let asset = library.asset(for: id) else { return }
            image = try? await PhotoLibraryIO.shared.previewImage(
                for: asset, targetPixelSize: CGSize(width: 1200, height: 1200))
        }
    }
}
