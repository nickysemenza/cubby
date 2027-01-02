#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI

    struct WardrobeWearPiece: Identifiable {
        let id: String
        let name: String
        let available: Bool
    }

    enum WardrobeWearCopy {
        static let householdVisibilityFooter =
            "Wear entries appear under your name and are visible to the household."
    }

    enum WardrobeWearSelection {
        static func toggleBinding(
            for id: String,
            in selection: Binding<Set<String>>,
            inverted: Bool = false
        ) -> Binding<Bool> {
            Binding(
                get: {
                    let present = selection.wrappedValue.contains(id)
                    return inverted ? !present : present
                },
                set: { checked in
                    let shouldContain = inverted ? !checked : checked
                    if shouldContain {
                        selection.wrappedValue.insert(id)
                    } else {
                        selection.wrappedValue.remove(id)
                    }
                }
            )
        }
    }

    struct WardrobeWearPieceSection<Piece: Identifiable, Header: View, Row: View>: View {
        let pieces: [Piece]
        let footer: String
        @ViewBuilder let header: () -> Header
        @ViewBuilder let row: (Piece) -> Row

        init(
            pieces: [Piece],
            footer: String = WardrobeWearCopy.householdVisibilityFooter,
            @ViewBuilder header: @escaping () -> Header,
            @ViewBuilder row: @escaping (Piece) -> Row
        ) {
            self.pieces = pieces
            self.footer = footer
            self.header = header
            self.row = row
        }

        var body: some View {
            Section {
                ForEach(pieces) { piece in
                    row(piece)
                }
            } header: {
                header()
            } footer: {
                Text(footer)
            }
        }
    }

    struct WardrobeWearView: View {
        @Environment(AppModel.self) private var app
        @Environment(\.dismiss) private var dismiss
        @State private var selected: Set<String>
        @State private var pending: WardrobeWearAction?
        @State private var receipt: WardrobeWearReceipt?
        @State private var notice: String?
        @State private var failure: String?
        @State private var isWorking = false
        let pieces: [WardrobeWearPiece]
        let wearer: String

        init(pieces: [WardrobeWearPiece], wearer: String) {
            self.pieces = pieces
            self.wearer = wearer
            // This snapshot starts with every available piece checked.
            _selected = State(initialValue: Set(pieces.filter(\.available).map(\.id)))  // state-init-ok
        }

        var body: some View {
            NavigationStack {
                Form {
                    WardrobeWearPieceSection(
                        pieces: pieces,
                        footer: "Wear days are visible to the household."
                    ) {
                        Text(wearer)
                    } row: { piece in
                        if piece.available {
                            Toggle(
                                piece.name,
                                isOn: WardrobeWearSelection.toggleBinding(for: piece.id, in: $selected)
                            )
                            .disabled(isWorking || notice != nil || pending != nil)
                        } else {
                            LabeledContent(piece.name, value: "Unavailable")
                                .foregroundStyle(.secondary)
                        }
                    }

                    if let notice {
                        Section {
                            Label(notice, icon: .check)
                            if let token = receipt?.undoToken {
                                Button("Undo wear") { Task { await undo(token) } }
                                    .disabled(isWorking)
                            }
                        }
                    } else {
                        Button(pending == nil ? "Log wear today" : "Retry logging wear") {
                            Task { await log() }
                        }
                        .disabled(selected.isEmpty || isWorking)
                    }
                    if isWorking { LoadingIndicator.spinner(label: "Updating wear log") }
                    if let failure { DiagnosticMessage(diagnostic: .from(message: failure)) }
                }
                .navigationTitle("What did you wear?")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }.disabled(isWorking)
                    }
                }
            }
            .interactiveDismissDisabled(isWorking)
        }

        private func log() async {
            guard !isWorking, !selected.isEmpty else { return }
            let action = WardrobeWearAction(productIDs: Array(selected), retrying: pending)
            pending = action
            isWorking = true
            failure = nil
            defer { isWorking = false }
            do {
                let result = try await WardrobeClient(app: app).log(action)
                pending = nil
                receipt = result
                switch result.recordedProductIDs.count {
                case 0: notice = "Already logged today"
                case 1: notice = "Logged 1 piece"
                case let count: notice = "Logged \(count) pieces"
                }
                if let notice { AccessibilityNotification.Announcement(notice).post() }
            } catch {
                failure = error.userMessage
            }
        }

        private func undo(_ token: String) async {
            guard !isWorking else { return }
            isWorking = true
            failure = nil
            defer { isWorking = false }
            do {
                try await WardrobeClient(app: app).undo(token, entity: .product)
                receipt = nil
                notice = "Wear undone"
                AccessibilityNotification.Announcement("Wear undone").post()
            } catch {
                failure = error.userMessage
            }
        }
    }

    struct WardrobeGarmentActions: View {
        @Environment(AppModel.self) private var app
        @State private var fitHistory: WardrobeFitsOut?
        @State private var pendingFit: WardrobeWriteAttempt<WardrobeFitIntent>?
        @State private var fitUndo: String?
        @State private var notice: String?
        @State private var failure: String?
        @State private var isWorking = false
        @State private var showingWear = false
        let item: InventoryShelfItem
        let isOwnScope: Bool

        private var available: Bool {
            InventoryShelfMarkerSelection.availableQuantity(stock: item.quantity, groups: item.care.groups)
                > 0
        }

        private var ownsItem: Bool {
            if isOwnScope { return true }
            guard let viewer = fitHistory?.viewerMemberId else { return false }
            return item.owner?.id == viewer
        }

        private var myFit: ProductFitRecord? {
            fitHistory?.fits.first { $0.canEdit }
        }

        private var wearerName: String {
            fitHistory?.members.first { $0.id == fitHistory?.viewerMemberId }?.name ?? "You"
        }

        var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if ownsItem, available {
                    NavigationLink {
                        WardrobePairingDestination(
                            anchorProductID: item.productId.rawValue, anchorTitle: item.title)
                    } label: {
                        Label("Wear this with…", icon: .ai)
                            .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
                    }
                    .buttonStyle(.borderedProminent)
                    Button {
                        showingWear = true
                    } label: {
                        Label("Wore today", icon: .check)
                            .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
                    }
                    .buttonStyle(.bordered)
                }

                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    CubbySectionHeader("Fit")
                    if let fitHistory {
                        if ownsItem || myFit != nil {
                            Menu {
                                ForEach(ProductFitVerdict.allCases, id: \.self) { verdict in
                                    Button(verdict.wardrobeLabel) { Task { await setFit(verdict) } }
                                }
                                if myFit != nil {
                                    Button("Clear my fit", role: .destructive) { Task { await setFit(nil) } }
                                }
                            } label: {
                                LabeledContent("My fit", value: myFit?.verdict.wardrobeLabel ?? "Unconfirmed")
                                    .frame(minHeight: CubbyTokens.touchTarget)
                            }
                            .disabled(isWorking)
                        }
                        ForEach(fitHistory.fits.filter { !$0.canEdit }, id: \.memberId) { fit in
                            LabeledContent(fit.memberName, value: fit.verdict.wardrobeLabel)
                        }
                        if fitHistory.fits.isEmpty, !ownsItem {
                            Text("No fit judgments recorded.").foregroundStyle(.secondary)
                        }
                        Text("Fit judgments are visible to the household.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } else if failure == nil {
                        LoadingIndicator(label: "Loading fits")
                    }
                    if let notice {
                        HStack {
                            Text(notice)
                            Spacer()
                            if let fitUndo {
                                Button("Undo") { Task { await undoFit(fitUndo) } }
                                    .frame(minHeight: CubbyTokens.touchTarget)
                                    .disabled(isWorking)
                            }
                        }
                    }
                    if let failure {
                        if fitHistory == nil {
                            InlineLoadFailure(diagnostic: .from(message: failure), isRetrying: false) {
                                await load()
                            }
                        } else {
                            DiagnosticMessage(diagnostic: .from(message: failure))
                        }
                    }
                    if let pendingFit, pendingFit.intent.productID == item.productId, !isWorking {
                        Button("Retry fit change") { Task { await setFit(pendingFit.intent.verdict) } }
                            .frame(minHeight: CubbyTokens.touchTarget)
                    }
                }
                .padding(CubbyTokens.Space.md)
                .background(CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.sheet))
            }
            .task(id: item.productId) {
                fitHistory = nil
                if pendingFit?.intent.productID != item.productId { pendingFit = nil }
                fitUndo = nil
                notice = nil
                await load()
            }
            .reloadsForEntityChanges(of: [.product]) { await load() }
            .sheet(isPresented: $showingWear) {
                WardrobeWearView(
                    pieces: [.init(id: item.productId.rawValue, name: item.title, available: available)],
                    wearer: wearerName)
            }
        }

        private func load() async {
            let product = item.productId
            do {
                let result = try await app.client.wardrobeFits(.init(productId: product))
                guard !Task.isCancelled, product == item.productId else { return }
                fitHistory = result
                failure = nil
            } catch {
                guard !Task.isCancelled, product == item.productId else { return }
                failure = error.userMessage
            }
        }

        private func setFit(_ verdict: ProductFitVerdict?) async {
            guard !isWorking else { return }
            let intent = WardrobeFitIntent(productID: item.productId, verdict: verdict)
            let action = WardrobeWriteAttempt(intent, retrying: pendingFit)
            pendingFit = action
            isWorking = true
            failure = nil
            defer { isWorking = false }
            do {
                let result = try await app.client.setProductFit(
                    .init(
                        actionId: action.id, productId: action.intent.productID,
                        verdict: action.intent.verdict))
                app.recordEntityMutation(keys: [.product])
                guard pendingFit?.id == action.id else { return }
                pendingFit = nil
                fitUndo = result.undoToken
                notice = verdict == nil ? "Fit cleared" : "Fit recorded"
                await load()
            } catch {
                guard pendingFit?.id == action.id else { return }
                failure = error.userMessage
            }
        }

        private func undoFit(_ token: String) async {
            guard !isWorking else { return }
            isWorking = true
            failure = nil
            defer { isWorking = false }
            do {
                try await WardrobeClient(app: app).undo(token, entity: .product)
                fitUndo = nil
                notice = "Fit change undone"
                await load()
            } catch {
                failure = error.userMessage
            }
        }
    }
#endif
