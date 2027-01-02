#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI

    struct WardrobeGridView: View {
        @Environment(AppModel.self) private var app
        @ScaledMetric(relativeTo: .subheadline) private var tileWidth: CGFloat = 106
        @FocusState private var searchFocused: Bool
        @State private var search = ""
        @State private var color: String?
        @State private var loadedInput: WardrobeInput?
        @State private var result: WardrobeOut?
        @State private var failure: String?
        @State private var pageFailure: String?
        @State private var paging = false
        @State private var visibleID: InventoryEntryCode?
        @State private var writes = InventoryShelfWriteModel()
        @State private var showingOutfits = false

        let onReturn: () -> Void
        let onCapture: () -> Void

        private var input: WardrobeInput {
            let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
            return WardrobeInput(q: query.isEmpty ? nil : String(query.prefix(240)), color: color)
        }

        var body: some View {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    results
                }
                .padding(.horizontal, CubbyTokens.Space.xs)
                .padding(.bottom, CubbyTokens.Space.lg)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .scrollPosition(id: $visibleID, anchor: .top)
            .safeAreaInset(edge: .bottom, spacing: 0) { filters }
            .refreshable { await load(input) }
            .cubbyScreen()
            .background(CubbyTokens.canvas)
            .navigationTitle("Wardrobe")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
            .navigationDestination(for: WardrobeTile.self) { item in
                WardrobeStockDestination(id: item.id, writes: writes) { maker in
                    selectColor(nil)
                    search = maker.name
                }
            }
            .navigationDestination(isPresented: $showingOutfits) {
                WardrobePairingDestination()
            }
            .task(id: input) {
                let request = input
                guard loadedInput != request else { return }
                if request.q != loadedInput?.q && (request.q != nil || loadedInput != nil) {
                    do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                }
                await load(request)
            }
            .reloadsForEntityChanges(
                of: [.inventory, .product, .location, .image], ready: loadedInput == input
            ) {
                await load(input)
            }
        }

        @ViewBuilder
        private var results: some View {
            if let failure, result == nil {
                LoadFailureView(title: "Wardrobe", message: failure) {
                    await load(input)
                }
                .padding(CubbyTokens.Space.lg)
            } else if let failure, loadedInput != input {
                InlineLoadFailure(diagnostic: .from(message: failure)) {
                    await load(input)
                }
                .padding(CubbyTokens.Space.lg)
            } else if let result, loadedInput == input {
                if result.items.isEmpty {
                    ContentUnavailableView {
                        Label(
                            result.total == 0 ? "No clothes in your wardrobe yet" : "No matching clothes",
                            icon: .apparel)
                    } description: {
                        EmptyView()
                    } actions: {
                        if result.total > 0 {
                            Button("Clear filters", action: clearFilters).buttonStyle(.bordered)
                        }
                    }
                    .frame(maxWidth: .infinity)
                } else {
                    let colored = result.items.prefix { $0.color != nil }
                    if !colored.isEmpty {
                        grid(colored)
                    }
                    if colored.count < result.items.count {
                        Text("No color yet")
                            .font(.headline)
                            .padding(.horizontal, CubbyTokens.Space.sm)
                            .accessibilityAddTraits(.isHeader)
                        grid(result.items.dropFirst(colored.count))
                    }
                    if let failure {
                        InlineLoadFailure(diagnostic: .from(message: failure)) {
                            await load(input)
                        }
                        .padding(CubbyTokens.Space.lg)
                    }
                    if let next = result.nextCursor {
                        pagination(cursor: next)
                    }
                }
            } else {
                LoadingIndicator.spinner(label: "Loading Wardrobe")
                    .frame(maxWidth: .infinity)
                    .padding(CubbyTokens.Space.lg)
            }
        }

        private func grid(_ items: ArraySlice<WardrobeTile>) -> some View {
            LazyVGrid(
                columns: [
                    GridItem(.adaptive(minimum: tileWidth), spacing: CubbyTokens.Space.xs, alignment: .top)
                ],
                alignment: .leading, spacing: CubbyTokens.Space.md
            ) {
                ForEach(items, id: \.id) { item in
                    NavigationLink(value: item) {
                        WardrobeGridTile(item: item)
                    }
                    .buttonStyle(.plain)
                    .id(item.id)
                }
            }
            .scrollTargetLayout()
        }

        private func pagination(cursor: String) -> some View {
            Group {
                if let pageFailure {
                    InlineLoadFailure(diagnostic: .from(message: pageFailure), isRetrying: paging) {
                        await loadMore(cursor, for: input)
                    }
                } else if paging {
                    LoadingIndicator.spinner(label: "Loading more clothes")
                } else {
                    Button("Load more clothes") {
                        Task { await loadMore(cursor, for: input) }
                    }
                    .buttonStyle(.bordered)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(CubbyTokens.Space.lg)
            .task(id: cursor) {
                if pageFailure == nil { await loadMore(cursor, for: input) }
            }
        }

        private var filters: some View {
            VStack(spacing: 0) {
                ScrollView(.horizontal) {
                    HStack(spacing: 0) {
                        colorBand(title: "All \((result?.total ?? 0).formatted())", value: nil)
                        if let result {
                            ForEach(result.colors, id: \.value) { swatch in
                                colorBand(
                                    title: colorName(swatch.value), value: swatch.value,
                                    hex: swatch.hex, count: swatch.count)
                            }
                        }
                    }
                }
                .accessibilityLabel("Primary color")
                .overlay(alignment: .top) { Divider() }
                HStack(spacing: CubbyTokens.Space.sm) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Image(.search)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                            .accessibilityHidden(true)
                        TextField("Search Wardrobe", text: $search)
                            .focused($searchFocused)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.search)
                            .onSubmit { searchFocused = false }
                            .accessibilityIdentifier("wardrobe.search")
                        if !search.isEmpty {
                            Button {
                                search = ""
                            } label: {
                                Image(.clear)
                                    .frame(
                                        minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Clear search")
                        }
                    }
                    .padding(.leading, CubbyTokens.Space.sm)
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .background(CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.control))
                    .overlay {
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.control).strokeBorder(
                            CubbyTokens.inputBorder)
                    }
                    Menu {
                        Picker("Primary color", selection: Binding(get: { color }, set: selectColor)) {
                            Text("All colors").tag(nil as String?)
                            ForEach(result?.colors ?? [], id: \.value) { swatch in
                                Text(colorName(swatch.value)).tag(Optional(swatch.value))
                            }
                        }
                        Button("Clear filters", action: clearFilters)
                    } label: {
                        Image(.filter)
                            .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                            .background(
                                CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.control)
                            )
                            .overlay {
                                RoundedRectangle(cornerRadius: CubbyTokens.Radius.control)
                                    .strokeBorder(CubbyTokens.inputBorder)
                            }
                    }
                    .accessibilityLabel("Wardrobe filters")
                    .accessibilityValue(color.map(colorName) ?? "All colors")
                }
                .padding(CubbyTokens.Space.sm)
            }
            .background(CubbyTokens.canvas)
        }

        private func colorName(_ value: String) -> String {
            value == "none" ? "No color yet" : value
        }

        private func colorBand(title: String, value: String?, hex: ProductSwatchHex? = nil, count: Int? = nil)
            -> some View
        {
            let selected = value == color
            let shade = hex.flatMap { Color(swatchHex: $0) }
            return Button {
                selectColor(selected ? nil : value)
            } label: {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .foregroundStyle(hex.flatMap { Self.bandInk($0) } ?? CubbyTokens.foreground)
                    .background(shade ?? CubbyTokens.surface)
                    .overlay(alignment: .bottom) {
                        if selected {
                            Rectangle()
                                .fill(hex.flatMap { Self.bandInk($0) } ?? CubbyTokens.cta)
                                .frame(height: 3)
                        }
                    }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(count.map { "\(title), \($0.formatted()) items" } ?? title)
            .accessibilityAddTraits(selected ? .isSelected : [])
        }

        private static func bandInk(_ hex: ProductSwatchHex) -> Color? {
            guard let rgb = UInt32(hex.dropFirst(), radix: 16) else { return nil }
            func channel(_ shift: UInt32) -> Double {
                let value = Double((rgb >> shift) & 255) / 255
                return value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4)
            }
            let luminance = channel(16) * 0.2126 + channel(8) * 0.7152 + channel(0) * 0.0722
            return luminance > 0.179 ? .black : .white  // token-ok: WCAG contrast over a stored color swatch
        }

        @ToolbarContentBuilder
        private var toolbar: some ToolbarContent {
            ToolbarItem(placement: .topBarLeading) {
                Button("Cubby", systemImage: CubbyIcon.back.systemName, action: onReturn)
                    .accessibilityIdentifier("wardrobe.return")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu("More Wardrobe options", systemImage: CubbyIcon.more.systemName) {
                    NavigationLink {
                        WardrobeInsightsView()
                    } label: {
                        Label("Wardrobe insights", icon: .insights)
                    }
                    Button("Outfit ideas") {
                        searchFocused = false
                        showingOutfits = true
                    }
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Add photos") {
                    searchFocused = false
                    onCapture()
                }
                .accessibilityIdentifier("capture.toolbar")
            }
        }

        private func selectColor(_ value: String?) {
            guard value != color else { return }
            color = value
            visibleID = nil
        }

        private func clearFilters() {
            search = ""
            selectColor(nil)
        }

        static func collectRefreshPages<Item, ID: Hashable>(
            first: (items: [Item], nextCursor: String?),
            targetCount: Int,
            id: (Item) -> ID,
            fetchPage: (String) async throws -> (items: [Item], nextCursor: String?)
        ) async throws -> (items: [Item], nextCursor: String?) {
            var seenIDs = Set<ID>()
            var items = first.items.filter { seenIDs.insert(id($0)).inserted }
            var nextCursor = first.nextCursor
            var seenCursors: Set<String> = []
            while items.count < targetCount,
                let next = nextCursor,
                seenCursors.insert(next).inserted
            {
                let response = try await fetchPage(next)
                try Task.checkCancellation()
                items.append(contentsOf: response.items.filter { seenIDs.insert(id($0)).inserted })
                if let cursor = response.nextCursor, seenCursors.contains(cursor) {
                    nextCursor = nil
                    break
                }
                nextCursor = response.nextCursor
            }
            return (items, nextCursor)
        }

        private func load(_ request: WardrobeInput) async {
            failure = nil
            pageFailure = nil
            let sameInput = request == loadedInput
            let previousCount = sameInput ? (result?.items.count ?? 0) : 0
            do {
                var refreshed = try await app.client.wardrobe(request)
                let paged = try await Self.collectRefreshPages(
                    first: (refreshed.items, refreshed.nextCursor),
                    targetCount: previousCount,
                    id: \.id
                ) { next in
                    var page = request
                    page.cursor = next
                    let response = try await app.client.wardrobe(page)
                    return (response.items, response.nextCursor)
                }
                refreshed.items = paged.items
                refreshed.nextCursor = paged.nextCursor
                guard input == request, !Task.isCancelled else { return }
                loadedInput = request
                result = refreshed
                if !sameInput { visibleID = refreshed.items.first?.id }
            } catch {
                guard input == request, !Task.isCancelled else { return }
                failure = error.userMessage
            }
        }

        private func loadMore(_ cursor: String, for request: WardrobeInput) async {
            guard request == loadedInput, result?.nextCursor == cursor, !paging else { return }
            paging = true
            pageFailure = nil
            defer { paging = false }
            do {
                var page = request
                page.cursor = cursor
                let response = try await app.client.wardrobe(page)
                guard input == request, result?.nextCursor == cursor, !Task.isCancelled else { return }
                var updated = result
                let displayed = Set(updated?.items.map(\.id) ?? [])
                updated?.items.append(contentsOf: response.items.filter { !displayed.contains($0.id) })
                updated?.nextCursor = response.nextCursor
                result = updated
            } catch {
                guard input == request, !Task.isCancelled else { return }
                pageFailure = error.userMessage
            }
        }
    }

    private struct WardrobeGridTile: View {
        let item: WardrobeTile

        private var photo: URL? { item.photoUrl.flatMap { URL(string: $0) } }
        private var caption: String {
            [item.size, item.place].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        }
        private var quantity: String? {
            item.quantity == 1 && item.unit == "each"
                ? nil : inventoryShelfQuantity(item.quantity, unit: item.unit)
        }

        var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                GeometryReader { geometry in
                    if let photo {
                        MediaCover(url: photo, size: geometry.size.width, symbol: .apparel)
                    } else {
                        VStack(spacing: CubbyTokens.Space.xs) {
                            Image(.apparel)
                            Text("No photo").font(.caption)
                        }
                        .foregroundStyle(CubbyTokens.foreground)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(CubbyTokens.well)
                    }
                }
                .aspectRatio(1, contentMode: .fit)
                VStack(alignment: .leading, spacing: 0) {
                    Text(item.name).font(.subheadline.weight(.semibold))
                    Text(caption).font(.caption).foregroundStyle(CubbyTokens.foregroundSecondary)
                    if let quantity {
                        Text(quantity).font(.caption).foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.xs)
                .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .foregroundStyle(CubbyTokens.foreground)
            .contentShape(.rect)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(
                [
                    item.name, item.size, item.place, quantity, item.color ?? "No color yet",
                    photo == nil ? "No photo" : nil,
                ]
                .compactMap { $0 }.joined(separator: ", ")
            )
        }
    }

    private struct WardrobeStockDestination: View {
        @Environment(AppModel.self) private var app
        @State private var detail: InventoryShelfOut?
        @State private var failure: String?
        let id: InventoryEntryCode
        let writes: InventoryShelfWriteModel
        let filterMaker: (InventoryShelfMaker) -> Void

        var body: some View {
            Group {
                if let detail, let item = detail.items.first {
                    InventoryShelfDetailView(
                        initial: item, choices: detail.choices, scope: .me, writes: writes,
                        filterMaker: filterMaker, showsWardrobeActions: true)
                } else if let failure {
                    LoadFailureView(title: "garment", message: failure) { await load() }
                } else if detail != nil {
                    ContentUnavailableView(
                        "Item no longer available", systemImage: CubbyIcon.apparel.systemName)
                } else {
                    LoadingIndicator.screen(label: "Loading garment")
                }
            }
            .task { if detail == nil { await load() } }
        }

        private func load() async {
            do {
                detail = try await app.client.inventoryShelf(.init(scope: .me, inventoryId: id))
                failure = nil
            } catch {
                guard !Task.isCancelled else { return }
                failure = error.userMessage
            }
        }
    }
#endif
