#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI

    extension ProductFitVerdict {
        var wardrobeLabel: String {
            switch self {
            case .fits: "Fits"
            case .tooSmall: "Too small"
            case .tooLarge: "Too large"
            case .afterAlterations: "Fits after alterations"
            case .unrecognized: "Unknown fit"
            }
        }
    }

    struct WardrobeFitView: View {
        @Environment(AppModel.self) private var app
        @State private var household: WardrobeFitsOut?
        @State private var fits: WardrobeFitComparisonOut?
        @State private var selectedMember: String?
        @State private var query = ""
        @State private var failure: String?
        let onReturn: () -> Void

        private var wearer: String {
            household?.members.first { $0.id == (selectedMember ?? household?.viewerMemberId) }?.name ?? "You"
        }

        var body: some View {
            List {
                Section {
                    if let household {
                        Picker("Wearer", selection: $selectedMember) {
                            Text("Me").tag(nil as String?)
                            ForEach(household.members.filter { $0.id != household.viewerMemberId }, id: \.id)
                            {
                                Text($0.name).tag(Optional($0.id))
                            }
                        }
                    }
                    NavigationLink {
                        WardrobeShoppingComparison(
                            wearer: wearer, memberID: selectedMember, knownFits: fits)
                    } label: {
                        Label("Shopping comparison", icon: .length)
                    }
                    .disabled(fits == nil)
                }
                if let fits {
                    WardrobeFitSections(fits: fits, wearer: wearer, query: query)
                }
                if let failure {
                    InlineLoadFailure(diagnostic: .from(message: failure), isRetrying: false) {
                        await load(member: selectedMember)
                    }
                } else if fits == nil {
                    ProgressView("Loading fit history")
                }
            }
            .navigationTitle("Fit")
            .searchable(text: $query, prompt: "Brand, cut, or labeled size")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cubby", systemImage: CubbyIcon.back.systemName, action: onReturn)
                        .accessibilityIdentifier("wardrobe.return")
                }
            }
            .task(id: selectedMember) { await load(member: selectedMember) }
            .refreshable { await load(member: selectedMember) }
            .reloadsForEntityChanges(of: [.product, .inventory]) {
                await load(member: selectedMember)
            }
        }

        private func load(member: String?) async {
            failure = nil
            fits = nil
            do {
                if household == nil {
                    household = try await app.client.wardrobeFits(.init())
                }
                let result = try await app.client.wardrobeFitComparison(.init(memberId: member))
                guard !Task.isCancelled, member == selectedMember else { return }
                fits = result
            } catch {
                guard !Task.isCancelled, member == selectedMember else { return }
                failure = error.userMessage
            }
        }
    }

    private struct WardrobeFitSections: View {
        let fits: WardrobeFitComparisonOut
        let wearer: String
        var query = ""
        var candidateSummary: String?

        var body: some View {
            Section {
                if let candidateSummary { Text(candidateSummary) }
                let matches = filtered(fits.confirmed)
                if matches.isEmpty {
                    Text(query.isEmpty ? "No confirmed fits for \(wearer)" : "No matching confirmed fits")
                        .foregroundStyle(.secondary)
                }
                ForEach(matches, id: \.productId) { WardrobeFitRow(choice: $0) }
            } header: {
                Text("Confirmed fits")
            } footer: {
                if candidateSummary != nil {
                    Text(
                        "Use a known fit as a starting point. Compare garment measurements or try the candidate on."
                    )
                } else {
                    Text("Fit judgments are visible to the household.")
                }
            }
            if !filtered(fits.altered).isEmpty {
                Section("Fits after alterations") {
                    ForEach(filtered(fits.altered), id: \.productId) { WardrobeFitRow(choice: $0) }
                }
            }
            if !filtered(fits.otherJudgments).isEmpty {
                Section("Other fit judgments") {
                    ForEach(filtered(fits.otherJudgments), id: \.productId) { WardrobeFitRow(choice: $0) }
                }
            }
            if !filtered(fits.unconfirmed).isEmpty {
                Section("Owned sizes · Unconfirmed") {
                    ForEach(filtered(fits.unconfirmed), id: \.productId) { WardrobeFitRow(choice: $0) }
                }
            }
        }

        private func filtered(_ choices: [WardrobeFitChoice]) -> [WardrobeFitChoice] {
            let terms = query.split(whereSeparator: \.isWhitespace)
            return choices.filter { choice in
                let text = [choice.name, choice.brand, choice.cut, choice.garmentType, choice.size]
                    .compactMap { $0 }.joined(separator: " ")
                return terms.allSatisfy { text.localizedStandardContains(String($0)) }
            }
        }
    }

    private struct WardrobeFitRow: View {
        let choice: WardrobeFitChoice

        var body: some View {
            NavigationLink {
                RouteDestinationView(
                    route: .entityDetail(.product, id: choice.productId.rawValue), stack: .local)
            } label: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(choice.name)
                    let facts = [choice.brand, choice.cut].compactMap { $0 }
                    let cleanSize = choice.size?.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !facts.isEmpty || (cleanSize != nil && !(cleanSize?.isEmpty ?? true)) {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            if !facts.isEmpty {
                                Text(facts.joined(separator: " · "))
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                            if let size = cleanSize, !size.isEmpty {
                                Text(size)
                                    .font(.caption.monospaced().weight(.medium))
                                    .foregroundStyle(CubbyTokens.foreground)
                                    .padding(.horizontal, CubbyTokens.Space.sm)
                                    .padding(.vertical, CubbyTokens.Space.xs)
                                    .background(
                                        CubbyTokens.well,
                                        in: .rect(cornerRadius: CubbyTokens.Radius.control)
                                    )
                            }
                        }
                    }
                    if let verdict = choice.verdict {
                        Text(verdict.wardrobeLabel)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    private struct WardrobeShoppingComparison: View {
        @Environment(AppModel.self) private var app
        @State private var brand = ""
        @State private var cut = ""
        @State private var size = ""
        @State private var garmentType: GarmentType = .jeans
        @State private var comparison: WardrobeFitComparisonOut?
        @State private var pairs: [InventoryShelfItem] = []
        @State private var alternatives: [InventoryShelfItem] = []
        @State private var submittedSummary: String?
        @State private var comparisonNote: String?
        @State private var failure: String?
        @State private var isComparing = false
        let wearer: String
        let memberID: String?
        let knownFits: WardrobeFitComparisonOut?

        var body: some View {
            Form {
                Section("Candidate") {
                    Picker("Garment", selection: $garmentType) {
                        ForEach(GarmentType.allCases, id: \.self) { type in
                            Text(type.rawValue).tag(type)
                        }
                    }
                    TextField("Brand", text: $brand)
                    TextField("Cut", text: $cut)
                    TextField("Labeled size", text: $size)
                    Button("Compare for \(wearer)") {
                        Task { await compare() }
                    }
                    .disabled(isComparing || clean(size) == nil)
                }
                .disabled(isComparing)
                if isComparing { ProgressView("Comparing fits") }
                if let failure {
                    InlineLoadFailure(diagnostic: .from(message: failure), isRetrying: isComparing) {
                        await compare()
                    }
                }
                if let comparison {
                    if let comparisonNote { Text(comparisonNote).font(.footnote).foregroundStyle(.secondary) }
                    WardrobeFitSections(fits: comparison, wearer: wearer, candidateSummary: submittedSummary)
                    if !pairs.isEmpty {
                        Section {
                            ForEach(pairs, id: \.productId) { piece in
                                product(piece)
                            }
                        } header: {
                            Text("Pairs with")
                        } footer: {
                            Text("Try these pieces together to check proportions and hem length.")
                        }
                    }
                    if !alternatives.isEmpty {
                        Section("Similar pieces already owned") {
                            ForEach(alternatives, id: \.productId) { product($0) }
                        }
                    }
                }
            }
            .navigationTitle("Shopping comparison")
            .navigationBarTitleDisplayMode(.inline)
        }

        private func compare() async {
            guard !isComparing else { return }
            isComparing = true
            comparison = nil
            failure = nil
            defer { isComparing = false }
            let candidateBrand = clean(brand)
            let candidateCut = clean(cut)
            let candidateSize = clean(size)
            let choices =
                knownFits.map { $0.confirmed + $0.altered + $0.otherJudgments + $0.unconfirmed } ?? []
            let vendor = choices.first {
                guard let brand = $0.brand, let candidateBrand else { return false }
                return WardrobeBrandName.matches(brand, candidateBrand)
            }?.vendorId
            do {
                async let result = app.client.wardrobeFitComparison(
                    .init(
                        memberId: memberID, vendorId: vendor, garmentType: garmentType,
                        cut: candidateCut, size: candidateSize))
                async let stock = WardrobeClient(app: app).closet(scope: memberID == nil ? .me : .all)
                let (fits, closet) = try await (result, stock)
                guard !Task.isCancelled else { return }
                let available = closet.filter { item in
                    (memberID == nil || item.owner?.id == memberID)
                        && WardrobeOutfitMatching.availableQuantity(
                            stock: item.quantity, groups: item.care.groups) > 0
                }
                let supplemental = localComparisonPieces(for: garmentType, fits: fits, stock: available)
                pairs = supplemental.pairs
                alternatives = supplemental.alternatives
                submittedSummary = [
                    candidateBrand, garmentType.rawValue, candidateCut, candidateSize.map { "Label \($0)" },
                ].compactMap { $0 }.joined(separator: " · ")
                comparisonNote =
                    candidateBrand != nil && vendor == nil
                    ? "No records match that brand. These sizes are from other brands." : nil
                comparison = fits
            } catch {
                guard !Task.isCancelled else { return }
                failure = error.userMessage
            }
        }

        private func localComparisonPieces(
            for type: GarmentType, fits: WardrobeFitComparisonOut, stock: [InventoryShelfItem]
        ) -> (pairs: [InventoryShelfItem], alternatives: [InventoryShelfItem]) {
            let stockByProduct = Dictionary(
                stock.map { ($0.productId, $0) }, uniquingKeysWith: { first, _ in first })
            let ranked = fits.confirmed + fits.unconfirmed + fits.altered + fits.otherJudgments
            let rankedStock = ranked.compactMap { stockByProduct[$0.productId] }
            let otherOwned = stock.filter { $0.type == type }.sorted {
                $0.title.localizedStandardCompare($1.title) == .orderedAscending
            }
            var seen: Set<ProductCode> = []
            let alternatives = (rankedStock + otherOwned).filter { seen.insert($0.productId).inserted }
                .prefix(2)
            let candidate = WardrobeOutfitPiece(
                id: "candidate", productId: "candidate", title: type.rawValue, type: type.rawValue,
                color: nil, secondaryColor: nil, imageURL: nil, availableQuantity: 1)
            let pieces = stockByProduct.values.map(\.wardrobePiece)
            let option = WardrobeOutfitMatching.make(
                pieces: pieces + [candidate], prompt: "", photoColor: nil,
                anchorProductID: candidate.productId
            ).first
            let related = option?.pieces.filter { $0.productId != candidate.productId } ?? []
            let pairs = related.compactMap { stockByProduct[ProductCode($0.productId)] }
            return (pairs, Array(alternatives))
        }

        private func product(_ item: InventoryShelfItem) -> some View {
            NavigationLink {
                RouteDestinationView(
                    route: .entityDetail(.product, id: item.productId.rawValue), stack: .local)
            } label: {
                HStack(spacing: CubbyTokens.Space.md) {
                    MediaCover(
                        url: item.cover.flatMap { URL(string: $0.url) }, size: 44, symbol: .apparel,
                        contentMode: .fit)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(item.title)
                        let details = [item.maker?.name, item.size.map { "Label \($0)" }].compactMap { $0 }
                        if !details.isEmpty {
                            Text(details.joined(separator: " · ")).font(.subheadline).foregroundStyle(
                                .secondary)
                        }
                        if item.color.displayName != nil {
                            ColorLabel(item.color, size: .small)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }

        private func clean(_ value: String) -> String? {
            let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
            return value.isEmpty ? nil : String(value.prefix(120))
        }
    }

    extension InventoryShelfItem {
        var wardrobePiece: WardrobeOutfitPiece {
            WardrobeOutfitPiece(
                id: id.rawValue, productId: productId.rawValue, title: title, type: type?.rawValue,
                color: colorFamily?.rawValue, secondaryColor: secondaryColorFamily?.rawValue,
                imageURL: cover.flatMap { URL(string: $0.url) },
                availableQuantity: WardrobeOutfitMatching.availableQuantity(
                    stock: quantity, groups: care.groups),
                shade: color
            )
        }
    }
#endif
