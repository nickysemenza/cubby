import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// The editor's photo section: the record's existing images in `model.imageOrder` (drag to
/// reorder, swipe to remove), the photos picked this session, and Add photos (Cubby's picker in
/// select-only mode). Picked photos upload on save (`PendingImageUploader`), so create mode carries them
/// too. Selection keeps capture dates, which the host reads for its `observedOn` suggestion.
struct EntityImageBlock: View {
    @Bindable var model: GenericEntityEditModel
    @Binding var selections: [PhotoSelectionItem]
    let uploadStatus: String?
    let uploadError: String?
    let onRetryUpload: (() -> Void)?
    let disabled: Bool
    @State private var picking: PhotoPickerRequest?

    private static let maxPhotos = 20

    private var existing: [ImageCode: (url: URL?, filename: String)] {
        Self.existingImages(in: model.original)
    }

    static func existingImages(in record: JSONValue?) -> [ImageCode: (url: URL?, filename: String)] {
        var map: [ImageCode: (URL?, String)] = [:]
        for attachment in record?["attachments"]?.arrayValue ?? [] {
            guard let id = attachment["id"]?.stringValue else { continue }
            map[ImageCode(id)] = (
                attachment.recordValue("url")?.stringValue.flatMap(URL.init(string:)),
                attachment["filename"]?.stringValue ?? ""
            )
        }
        return map
    }

    /// An attachment's filename, or nil when it has none, so unnamed rows read by position.
    private func name(of id: ImageCode, in existing: [ImageCode: (url: URL?, filename: String)]) -> String? {
        guard let filename = existing[id]?.filename, !filename.isEmpty else { return nil }
        return filename
    }

    var body: some View {
        Section {
            let existing = existing
            ForEach(model.imageOrder, id: \.rawValue) { id in
                HStack(spacing: CubbyTokens.Space.md) {
                    MediaCover(url: existing[id]?.url, size: 48)
                    Text(name(of: id, in: existing) ?? "Photo").lineLimit(1)
                    Spacer()
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    if model.canRemoveImages {
                        Button("Remove", systemImage: CubbyIcon.remove.systemName, role: .destructive) {
                            remove(id)
                        }
                    }
                }
                .contextMenu {
                    if model.canRemoveImages {
                        DestructiveButton("Remove", icon: .remove) {
                            remove(id)
                        }
                    }
                }
                .accessibilityLabel(
                    name(of: id, in: existing).map { "Photo \($0)" }
                        ?? "Photo \((model.imageOrder.firstIndex(of: id) ?? 0) + 1)"
                )
                .accessibilityHint(existingPhotoHint)
                .moveDisabled(!model.canReorderImages)
                .deleteDisabled(!model.canRemoveImages)
            }
            .onMove { offsets, destination in
                guard model.canReorderImages else { return }
                model.imageOrder.move(fromOffsets: offsets, toOffset: destination)
            }
            .onDelete { offsets in
                guard model.canRemoveImages else { return }
                for id in offsets.map({ model.imageOrder[$0] }) { remove(id) }
            }
            .disabled(disabled)
            ForEach(selections) { item in
                HStack(spacing: CubbyTokens.Space.md) {
                    Image(decorative: item.preview, scale: 1)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 48, height: 48)
                        .clipShape(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous))
                    VStack(alignment: .leading) {
                        Text("New photo")
                        if let day = item.capturedAt {
                            DateDisplay(date: day)
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    Button {
                        selections.removeAll { $0.id == item.id }
                    } label: {
                        Label("Remove", icon: .clear)
                            .labelStyle(.iconOnly)
                            .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .foregroundStyle(.secondary)
                    .buttonStyle(.borderless)
                    .disabled(disabled)
                    .accessibilityLabel("Remove new photo")
                }
                .frame(minHeight: CubbyTokens.touchTarget)
            }
            if model.canAddImages, remainingCapacity > 0 {
                Button {
                    let selections = $selections
                    picking = PhotoPickerRequest(
                        mode: .selectOnly(title: "Add photos", limit: remainingCapacity) { items in
                            selections.wrappedValue.append(contentsOf: items)
                        })
                } label: {
                    Label("Add photos", icon: .addPhoto)
                }
                .disabled(disabled)
                .accessibilityIdentifier("editor.photos.add")
            }
            if let id = model.recordID, !model.imageOrder.isEmpty,
                !model.canRemoveImages || !model.canReorderImages
            {
                OpenOnWebButton(
                    target: .record(key: model.descriptor.key, id: id),
                    label: "Manage existing photos on web")
            }
            if let uploadError {
                ActionFailureNotice(
                    title: "Couldn’t upload photos",
                    message: uploadError,
                    canRetry: !disabled,
                    retry: onRetryUpload)
            } else if let uploadStatus {
                LoadingIndicator(label: uploadStatus)
            }
        } header: {
            HStack {
                Text("Photos")
                Spacer()
                #if os(iOS)
                    if model.canReorderImages && model.imageOrder.count > 1 {
                        EditButton().font(.caption)
                    }
                #endif
            }
        }
        .sheet(item: $picking) { request in AppHooks.photoPicker(request.mode) }
    }

    private var remainingCapacity: Int {
        max(0, Self.maxPhotos - model.imageOrder.count - selections.count)
    }

    private var existingPhotoHint: String {
        switch (model.canReorderImages, model.canRemoveImages) {
        case (true, true): "Drag to reorder or swipe to remove"
        case (true, false): "Drag to reorder"
        case (false, true): "Swipe to remove"
        case (false, false): ""
        }
    }

    private func remove(_ id: ImageCode) {
        model.removedImages.insert(id)
        model.imageOrder.removeAll { $0 == id }
    }
}
