#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI

    struct WardrobeInsightsView: View {
        @Environment(AppModel.self) private var app
        @State private var memberID: String?
        @State private var data: WardrobeInsightsOut?
        @State private var loadedMemberID: String?
        @State private var failure: String?

        var body: some View {
            Group {
                if let data {
                    List {
                        if data.members.count > 1 {
                            Picker("Wearer", selection: $memberID) {
                                Text("Me").tag(nil as String?)
                                ForEach(data.members.filter { $0.id != data.viewerMemberId }, id: \.id) {
                                    member in
                                    Text(member.name).tag(Optional(member.id))
                                }
                            }
                        }
                        if loadedMemberID == memberID {
                            ownership("Brands owned", buckets: data.brands)
                            ownership("Colors owned", buckets: data.colors)
                            Section {
                                if data.wear.isEmpty {
                                    Text("No wear days recorded").foregroundStyle(.secondary)
                                }
                                ForEach(data.wear, id: \.productId) { garment in
                                    NavigationLink {
                                        RouteDestinationView(
                                            route: .entityDetail(.product, id: garment.productId.rawValue),
                                            stack: .local)
                                    } label: {
                                        LabeledContent(garment.name) {
                                            Text(garment.loggedDays.formatted()).monospacedDigit()
                                        }
                                    }
                                }
                            } header: {
                                Text("Logged wear days")
                            } footer: {
                                Text("Counts days the wearer logged each piece.")
                            }
                        } else if failure == nil {
                            LoadingIndicator(label: "Loading wardrobe insights")
                        }
                        if let failure {
                            InlineLoadFailure(diagnostic: .from(message: failure), isRetrying: false) {
                                await load(member: memberID)
                            }
                        }
                    }
                    .refreshable { await load(member: memberID) }
                } else if let failure {
                    LoadFailureView(title: "wardrobe insights", message: failure) {
                        await load(member: memberID)
                    }
                } else {
                    LoadingIndicator.screen(label: "Loading wardrobe insights")
                }
            }
            .navigationTitle("Wardrobe insights")
            .navigationBarTitleDisplayMode(.inline)
            .task(id: memberID) { await load(member: memberID) }
            .reloadsForEntityChanges(of: [.inventory, .product]) { await load(member: memberID) }
        }

        private func ownership(_ title: String, buckets: [WardrobeOwnershipBucket]) -> some View {
            Section(title) {
                if buckets.isEmpty {
                    Text("No pieces recorded").foregroundStyle(.secondary)
                }
                ForEach(buckets, id: \.label) { bucket in
                    NavigationLink {
                        WardrobeOwnershipDetail(bucket: bucket, memberID: memberID)
                    } label: {
                        LabeledContent {
                            Text(inventoryShelfPieceCount(bucket.count)).monospacedDigit()
                        } label: {
                            HStack(spacing: CubbyTokens.Space.sm) {
                                if let shade = bucket.hex { ColorSwatch(hexes: [shade], size: .small) }
                                Text(bucket.label)
                            }
                        }
                    }
                }
            }
        }

        private func load(member: String?) async {
            failure = nil
            do {
                let result = try await app.client.wardrobeInsights(.init(memberId: member))
                guard !Task.isCancelled, member == memberID else { return }
                loadedMemberID = member
                data = result
            } catch {
                guard !Task.isCancelled, member == memberID else { return }
                failure = error.userMessage
            }
        }
    }

    private struct WardrobeOwnershipDetail: View {
        @Environment(AppModel.self) private var app
        @State private var items: [InventoryShelfItem]?
        @State private var failure: String?
        let bucket: WardrobeOwnershipBucket
        let memberID: String?

        var body: some View {
            Group {
                if let items {
                    List {
                        if items.isEmpty {
                            Text("These pieces are no longer in this wardrobe.")
                                .foregroundStyle(.secondary)
                        }
                        ForEach(items, id: \.productId) { item in
                            NavigationLink {
                                RouteDestinationView(
                                    route: .entityDetail(.product, id: item.productId.rawValue),
                                    stack: .local)
                            } label: {
                                HStack(spacing: CubbyTokens.Space.md) {
                                    MediaCover(
                                        url: item.cover.flatMap { URL(string: $0.url) }, size: 44,
                                        symbol: .apparel)
                                    Text(item.title)
                                }
                            }
                        }
                    }
                    .refreshable { await load() }
                } else if let failure {
                    LoadFailureView(title: "pieces", message: failure) { await load() }
                } else {
                    LoadingIndicator.screen(label: "Loading pieces")
                }
            }
            .navigationTitle(bucket.label)
            .navigationBarTitleDisplayMode(.inline)
            .task { await load() }
        }

        private func load() async {
            do {
                let stock = try await WardrobeClient(app: app).closet(scope: memberID == nil ? .me : .all)
                guard !Task.isCancelled else { return }
                let productIDs = Set(bucket.productIds)
                var seen: Set<ProductCode> = []
                items = stock.filter { item in
                    (memberID == nil || item.owner?.id == memberID) && productIDs.contains(item.productId)
                        && seen.insert(item.productId).inserted
                }
            } catch {
                guard !Task.isCancelled else { return }
                failure = error.userMessage
            }
        }
    }
#endif
