#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI

    package struct WardrobeClosetView: View {
        @Environment(AppModel.self) private var app
        @State private var tab = Section.closet
        @State private var hasSavedLooks = false

        private enum Section: Hashable {
            case closet, looks, fit
        }

        private let onReturn: () -> Void
        private let onCapture: () -> Void

        package init(onReturn: @escaping () -> Void, onCapture: @escaping () -> Void) {
            self.onReturn = onReturn
            self.onCapture = onCapture
        }

        package var body: some View {
            TabView(selection: $tab) {
                Tab("Closet", systemImage: CubbyIcon.apparel.systemName, value: .closet) {
                    navigation {
                        InventoryShelfView(
                            savedView: EntityCatalog[.inventory].presentation.savedViews.first {
                                $0.id == "wardrobe"
                            },
                            onReturn: onReturn,
                            onCapture: onCapture)
                    }
                }
                if hasSavedLooks || tab == .looks {
                    Tab("Looks", systemImage: CubbyIcon.ai.systemName, value: .looks) {
                        navigation {
                            WardrobeLooksView(onReturn: onReturn)
                        }
                    }
                }
                Tab("Fit", systemImage: CubbyIcon.length.systemName, value: .fit) {
                    navigation {
                        WardrobeFitView(onReturn: onReturn)
                    }
                }
            }
            .tint(CubbyTokens.cta)
            .task { await loadLooks() }
            .reloadsForEntityChanges(of: [.inventorySet]) { await loadLooks() }
        }

        private func navigation<Content: View>(@ViewBuilder content: () -> Content) -> some View {
            NavigationStack {
                content().navigationDestination(for: Route.self) { route in
                    RouteDestinationView(route: route, stack: .local)
                }
            }
        }

        private func loadLooks() async {
            do {
                let output = try await app.client.wardrobeLooks(.init())
                guard !Task.isCancelled else { return }
                hasSavedLooks = !output.looks.isEmpty
            } catch is CancellationError {
                return
            } catch {
                // Keep recovery reachable even if the first check for saved looks fails.
                hasSavedLooks = true
            }
        }
    }

    struct WardrobePairingDestination: View {
        @Environment(AppModel.self) private var app
        @State private var pendingWear: WardrobeWearAction?
        @State private var lookSave = WardrobeLookSaveSession()
        var anchorProductID: String?

        private var wardrobe: WardrobeClient { WardrobeClient(app: app) }

        var body: some View {
            WardrobeOutfitView(
                anchorProductID: anchorProductID,
                onPreview: { try await wardrobe.preview($0) },
                onSend: { try await wardrobe.style($0) },
                onSave: { _ = try await lookSave.save($0, app: app) },
                onWear: { try await wear($0) },
                onUndoWear: { receipt in
                    if let token = receipt.undoToken { try await wardrobe.undo(token, entity: .product) }
                }
            )
        }

        private func wear(_ ids: [String]) async throws -> WardrobeWearReceipt {
            let selection = WardrobeWearAction.selection(ids)
            let action =
                pendingWear.flatMap { $0.productIDs == selection ? $0 : nil }
                ?? WardrobeWearAction(productIDs: selection)
            pendingWear = action
            let receipt = try await wardrobe.log(action)
            pendingWear = nil
            return receipt
        }
    }
#endif
