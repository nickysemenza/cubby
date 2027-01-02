#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import PhotosUI
    import SwiftUI
    import UIKit

    struct WardrobeLooksView: View {
        static func validLookName(_ raw: String) -> String? {
            let title = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty, title.utf16.count <= 120 else { return nil }
            return title
        }

        @Environment(AppModel.self) private var app
        @State private var looks: [WardrobeLook]?
        @State private var failure: String?
        let onReturn: () -> Void

        var body: some View {
            List {
                if let looks, !looks.isEmpty {
                    Section("Visible to the household") {
                        ForEach(looks, id: \.id) { look in
                            NavigationLink(value: look) {
                                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                    Text(look.name).font(.headline)
                                    Label(look.authorName, icon: .person)
                                        .font(.subheadline)
                                        .foregroundStyle(.secondary)
                                    ForEach(look.pieces, id: \.productId) { piece in
                                        Text(piece.name)
                                            .font(.subheadline)
                                            .foregroundStyle(.secondary)
                                    }
                                    if look.pieces.contains(where: { !$0.available }) {
                                        Label("Some pieces are unavailable", icon: .info)
                                            .font(.caption)
                                            .foregroundStyle(CubbyTokens.warningInk)
                                    }
                                }
                            }
                        }
                    }
                } else if let failure {
                    InlineLoadFailure(diagnostic: .from(message: failure), isRetrying: false) { await load() }
                } else if looks != nil {
                    ContentUnavailableView(
                        "No saved looks", systemImage: CubbyIcon.apparel.systemName,
                        description: Text("Start a look from a garment in Wardrobe."))
                } else {
                    ProgressView("Loading looks")
                }
            }
            .navigationTitle("Looks")
            .navigationDestination(for: WardrobeLook.self) { look in
                WardrobeLookDetail(look: look)
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cubby", systemImage: CubbyIcon.back.systemName, action: onReturn)
                        .accessibilityIdentifier("wardrobe.return")
                }
            }
            .task { await load() }
            .refreshable { await load() }
            .reloadsForEntityChanges(of: [.inventorySet, .inventory, .product]) { await load() }
        }

        private func load() async {
            do {
                let result = try await app.client.wardrobeLooks(.init())
                guard !Task.isCancelled else { return }
                looks = result.looks
                failure = nil
            } catch {
                guard !Task.isCancelled else { return }
                failure = error.userMessage
            }
        }
    }

    private struct WardrobeLookDetail: View {
        @Environment(AppModel.self) private var app
        @State private var look: WardrobeLook
        @State private var inspirationURL: URL?
        @State private var productPhotos: [ProductCode: URL] = [:]
        @State private var viewer: String?
        @State private var isEditing = false
        @State private var isLogging = false
        @State private var isWorking = false
        @State private var isDeleted = false
        @State private var pendingRemoval: WardrobeWriteAttempt<String>?
        @State private var removalUndo: String?
        @State private var editUndo: String?
        @State private var failure: String?
        @State private var confirmDelete = false

        init(look: WardrobeLook) {
            _look = State(initialValue: look)  // state-init-ok: navigation snapshot
        }

        var body: some View {
            List {
                if isDeleted {
                    Label("Look removed", icon: .check)
                    if let removalUndo {
                        Button("Undo removal") { Task { await undoRemoval(removalUndo) } }
                            .disabled(isWorking)
                    }
                } else {
                    Section {
                        Label(look.authorName, icon: .person)
                    } footer: {
                        Text("Visible to the household.")
                    }
                    Section("Pieces") {
                        ForEach(look.pieces, id: \.productId) { piece in
                            NavigationLink {
                                RouteDestinationView(
                                    route: .entityDetail(.product, id: piece.productId.rawValue),
                                    stack: .local)
                            } label: {
                                HStack(spacing: CubbyTokens.Space.md) {
                                    MediaCover(
                                        url: productPhotos[piece.productId], size: 44, symbol: .apparel)
                                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                        Text(piece.name)
                                        if !piece.available {
                                            Text("Unavailable in \(look.authorName)’s wardrobe")
                                                .font(.caption)
                                                .foregroundStyle(CubbyTokens.warningInk)
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if let image = look.inspirationImageId {
                        Section("Inspiration") {
                            NavigationLink {
                                RouteDestinationView(
                                    route: .entityDetail(.image, id: image.rawValue), stack: .local)
                            } label: {
                                HStack(spacing: CubbyTokens.Space.md) {
                                    MediaCover(url: inspirationURL, size: 64, symbol: .image)
                                    Text("Shared inspiration photo")
                                }
                            }
                        }
                    }
                    if let editUndo {
                        Button("Undo look edit") { Task { await undoEdit(editUndo) } }
                            .disabled(isWorking)
                    }
                    if look.canEdit, look.pieces.contains(where: \.available) {
                        Button("Wore today", systemImage: CubbyIcon.check.systemName) { isLogging = true }
                    }
                    if look.canEdit, pendingRemoval == nil {
                        Button("Remove look", role: .destructive) { confirmDelete = true }
                            .disabled(isWorking)
                    }
                }
                if let failure { DiagnosticMessage(diagnostic: .from(message: failure)) }
                // A refresh can see the removal before the original response reaches this view.
                if pendingRemoval != nil {
                    Button(isWorking ? "Removing look…" : "Retry removing look", role: .destructive) {
                        Task { await remove() }
                    }
                    .disabled(isWorking)
                }
            }
            .navigationTitle(look.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if look.canEdit, !isDeleted {
                    ToolbarItem(placement: .primaryAction) {
                        Button("Edit") { isEditing = true }.disabled(isWorking)
                    }
                }
            }
            .task { await reload() }
            .task(id: look.inspirationImageId) {
                inspirationURL = nil
                if let image = look.inspirationImageId,
                    let photo = try? await app.client.imageDetail(id: image.rawValue), !Task.isCancelled
                {
                    inspirationURL = photo.imageURL
                }
            }
            .task(id: look.pieces.map(\.productId)) { await loadPhotos() }
            .refreshable { await reload() }
            .reloadsForEntityChanges(of: [.inventory, .inventorySet, .product]) {
                if !isDeleted { await reload() }
            }
            .sheet(isPresented: $isEditing) {
                WardrobeLookEditor(look: look) { result in
                    look = result.look
                    editUndo = result.undoToken
                    isEditing = false
                }
            }
            .sheet(isPresented: $isLogging) {
                WardrobeWearView(
                    pieces: look.pieces.map {
                        .init(id: $0.productId.rawValue, name: $0.name, available: $0.available)
                    },
                    wearer: viewer ?? look.authorName)
            }
            .confirmationDialog(
                "Remove “\(look.name)”?", isPresented: $confirmDelete, titleVisibility: .visible
            ) {
                Button("Remove look", role: .destructive) { Task { await remove() } }
            }
        }

        private func loadPhotos() async {
            let ids = look.pieces.map(\.productId)
            var photos: [ProductCode: URL] = [:]
            for id in ids {
                guard !Task.isCancelled else { return }
                if let row = try? await app.client.row(EntityCatalog[.product], id: id.rawValue) {
                    photos[id] = row.imageURL
                }
            }
            guard !Task.isCancelled, ids == look.pieces.map(\.productId) else { return }
            productPhotos = photos
        }

        private func reload() async {
            do {
                let result = try await app.client.wardrobeLooks(.init())
                guard !Task.isCancelled else { return }
                if let updated = result.looks.first(where: { $0.id == look.id }) {
                    look = updated
                } else {
                    isDeleted = true
                }
                viewer = result.members.first { $0.id == result.viewerMemberId }?.name
                failure = nil
            } catch {
                guard !Task.isCancelled else { return }
                failure = error.userMessage
            }
        }

        private func remove() async {
            guard !isWorking else { return }
            let action = WardrobeWriteAttempt(look.id, retrying: pendingRemoval)
            pendingRemoval = action
            isWorking = true
            failure = nil
            defer { isWorking = false }
            do {
                let result = try await app.client.deleteWardrobeLook(
                    .init(actionId: action.id, id: action.intent))
                pendingRemoval = nil
                removalUndo = result.undoToken
                isDeleted = true
                app.recordEntityMutation(keys: [.inventorySet])
            } catch {
                failure = error.userMessage
            }
        }

        private func undoEdit(_ token: String) async {
            guard !isWorking else { return }
            isWorking = true
            failure = nil
            defer { isWorking = false }
            do {
                try await WardrobeClient(app: app).undo(token, entity: .inventorySet)
                editUndo = nil
                await reload()
            } catch {
                failure = error.userMessage
            }
        }

        private func undoRemoval(_ token: String) async {
            guard !isWorking else { return }
            isWorking = true
            failure = nil
            defer { isWorking = false }
            do {
                try await WardrobeClient(app: app).undo(token, entity: .inventorySet)
                removalUndo = nil
                isDeleted = false
                await reload()
            } catch {
                failure = error.userMessage
            }
        }
    }

    private struct WardrobeLookEditor: View {
        @Environment(AppModel.self) private var app
        @Environment(\.dismiss) private var dismiss
        @State private var name: String
        @State private var selected: [ProductCode]
        @State private var available: [InventoryShelfItem] = []
        @State private var findingPieces = false
        @State private var search = ""
        @State private var photo: PhotosPickerItem?
        @State private var photoData: Data?
        @State private var lookSave = WardrobeLookSaveSession()
        @State private var sharePhoto = false
        @State private var removePhoto = false
        @State private var saving = false
        @State private var failure: String?
        let look: WardrobeLook
        let onSaved: (SaveWardrobeLookOut) -> Void

        init(look: WardrobeLook, onSaved: @escaping (SaveWardrobeLookOut) -> Void) {
            self.look = look
            self.onSaved = onSaved
            _name = State(initialValue: look.name)  // state-init-ok: editable draft
            _selected = State(initialValue: look.pieces.map(\.productId))  // state-init-ok: editable draft
        }

        var body: some View {
            NavigationStack {
                Form {
                    Section("Household look") {
                        TextField("Look name", text: $name)
                    }
                    Section("Pieces") {
                        ForEach(selected, id: \.self) { id in
                            if let piece = look.pieces.first(where: { $0.productId == id }) {
                                selectedRow(id, name: piece.name, unavailable: !piece.available)
                            } else if let piece = available.first(where: { $0.productId == id }) {
                                selectedRow(id, name: piece.title, unavailable: false)
                            }
                        }
                        DisclosureGroup("Add or swap pieces", isExpanded: $findingPieces) {
                            TextField("Search Wardrobe", text: $search)
                            ForEach(matches, id: \.productId) { item in
                                Button(item.title, systemImage: CubbyIcon.add.systemName) {
                                    selected.append(item.productId)
                                }
                                .disabled(selected.count >= 30)
                            }
                            if matches.isEmpty {
                                Text("No matching available pieces").foregroundStyle(.secondary)
                            }
                        }
                    }
                    Section {
                        if look.inspirationImageId != nil {
                            Toggle("Remove shared inspiration photo", isOn: $removePhoto)
                        }
                        PhotosPicker(selection: photoSelection, matching: .images) {
                            Label {
                                Text("Choose inspiration photo")
                            } icon: {
                                Image(.image)
                            }
                        }
                        if let photoData, let image = UIImage(data: photoData) {
                            Image(uiImage: image)
                                .resizable()
                                .scaledToFit()
                                .frame(maxHeight: 144)
                                .accessibilityLabel("Selected inspiration photo")
                            Toggle("Include inspiration photo", isOn: $sharePhoto)
                        }
                    } header: {
                        Text("Inspiration")
                    } footer: {
                        Text("An included photo is visible to the household.")
                    }
                    if let failure { DiagnosticMessage(diagnostic: .from(message: failure)) }
                }
                .disabled(saving)
                .navigationTitle("Edit look")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }.disabled(saving)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") { Task { await save() } }
                            .disabled(saving || !canSave)
                    }
                }
            }
            .interactiveDismissDisabled(saving)
            .task { await loadPieces() }
            .task(id: photo) { await readPhoto() }
        }

        private var photoSelection: Binding<PhotosPickerItem?> {
            Binding(
                get: { photo },
                set: {
                    photoData = nil
                    sharePhoto = false
                    photo = $0
                })
        }

        private var canSave: Bool {
            WardrobeLooksView.validLookName(name) != nil && !selected.isEmpty
        }

        private var matches: [InventoryShelfItem] {
            available.filter { item in
                !selected.contains(item.productId)
                    && (search.isEmpty || item.title.localizedStandardContains(search)
                        || item.maker?.name.localizedStandardContains(search) == true)
            }
        }

        private func selectedRow(_ id: ProductCode, name: String, unavailable: Bool) -> some View {
            HStack {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(name)
                    if unavailable {
                        Text("Unavailable").font(.caption).foregroundStyle(CubbyTokens.warningInk)
                    }
                }
                Spacer()
                Button("Remove \(name)", systemImage: CubbyIcon.close.systemName) {
                    selected.removeAll { $0 == id }
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
            }
        }

        private func loadPieces() async {
            do {
                let shelf = try await WardrobeClient(app: app).closet()
                var seen: Set<ProductCode> = []
                available = shelf.filter {
                    $0.wardrobePiece.availableQuantity > 0 && seen.insert($0.productId).inserted
                }
            } catch {
                guard !Task.isCancelled else { return }
                failure = error.userMessage
            }
        }

        private func readPhoto() async {
            guard let photo else { return }
            do {
                let data = try await photo.loadTransferable(type: Data.self)
                guard !Task.isCancelled else { return }
                guard let data, UIImage(data: data) != nil else { throw WardrobeFailure.invalidPhoto }
                photoData = data
            } catch {
                guard !Task.isCancelled else { return }
                failure = error.userMessage
            }
        }

        private func save() async {
            guard !saving, let title = WardrobeLooksView.validLookName(name), !selected.isEmpty else {
                return
            }
            saving = true
            failure = nil
            defer { saving = false }
            do {
                let draft = WardrobeLookDraft(
                    name: title, productIDs: selected.map(\.rawValue),
                    inspirationPhoto: sharePhoto ? photoData : nil
                )
                let result = try await lookSave.save(
                    draft, lookID: look.id, removeInspiration: removePhoto, app: app)
                onSaved(result)
            } catch {
                failure = error.userMessage
            }
        }
    }
#endif
