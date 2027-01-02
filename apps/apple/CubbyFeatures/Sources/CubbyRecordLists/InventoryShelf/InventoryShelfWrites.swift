#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import CubbyRecordWorkflows
    import Foundation
    import Observation
    import SwiftUI

    @MainActor
    @Observable
    final class InventoryShelfWriteModel {
        struct Event {
            let source: InventoryEntryCode
            let destination: InventoryEntryCode
        }

        private enum Undo {
            case stock(UndoInventoryShelfInput, item: InventoryEntryCode)
            case color(ProductColorUndo, item: InventoryEntryCode)
        }

        private(set) var event: Event?
        private(set) var revision = 0
        private(set) var message: String?
        private(set) var undoError: String?
        private(set) var isWriting = false
        private var undo: Undo?

        var canUndo: Bool { undo != nil }

        func save(_ request: EditInventoryShelfInput, message: String, app: AppModel) async throws {
            guard !isWriting else { throw Busy() }
            isWriting = true
            defer { isWriting = false }
            let result = try await app.client.editInventoryShelf(request)
            undo = .stock(
                UndoInventoryShelfInput(undoToken: result.undoToken, requestId: UUID().uuidString),
                item: result.inventoryId)
            publish(message, source: request.inventoryId, destination: result.inventoryId, app: app)
        }

        /// The color editor saves the brand's color or the product's own by itself, and says how to
        /// put it back.
        func colorSaved(for item: InventoryEntryCode, undo: ProductColorUndo?, app: AppModel) {
            self.undo = undo.map { .color($0, item: item) }
            publish("Color saved", source: item, destination: item, app: app)
        }

        func undoLast(app: AppModel) async {
            guard let undo, !isWriting else { return }
            isWriting = true
            undoError = nil
            defer { isWriting = false }
            do {
                switch undo {
                case .stock(let request, let item):
                    let result = try await app.client.undoInventoryShelf(request)
                    self.undo = nil
                    publish("Change undone", source: item, destination: result.inventoryId, app: app)
                case .color(let restore, let item):
                    try await restore(app.client)
                    self.undo = nil
                    publish("Change undone", source: item, destination: item, app: app)
                }
            } catch {
                app.handleInlineError(error, context: "Undo inventory change")
                undoError = error.userMessage
                if (error as? CubbyAPIError)?.isStaleInventory == true {
                    self.undo = nil
                }
            }
        }

        func closeNotice() {
            message = nil
            undoError = nil
            undo = nil
        }

        private func publish(
            _ message: String, source: InventoryEntryCode, destination: InventoryEntryCode, app: AppModel
        ) {
            self.message = message
            undoError = nil
            event = Event(source: source, destination: destination)
            revision += 1
            app.recordEntityMutation(keys: [.inventory, .product, .task, .expense])
            AccessibilityNotification.Announcement(message).post()
        }

        private struct Busy: LocalizedError {
            var errorDescription: String? { "Wait for the current inventory change to finish." }
        }
    }

    struct InventoryShelfNotice: View {
        @Environment(AppModel.self) private var appModel
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
        let writes: InventoryShelfWriteModel

        var body: some View {
            if let message = writes.message {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Label(message, icon: .check)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(CubbyTokens.foreground)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if writes.canUndo {
                            Button(writes.undoError == nil ? "Undo" : "Retry undo") {
                                Task { await writes.undoLast(app: appModel) }
                            }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(CubbyTokens.interaction)
                            .frame(minHeight: CubbyTokens.touchTarget)
                            .disabled(writes.isWriting)
                        }
                        Button {
                            writes.closeNotice()
                        } label: {
                            Image(.close)
                                .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Dismiss inventory update")
                        .disabled(writes.isWriting)
                    }
                    if let error = writes.undoError {
                        Label("Couldn’t undo. \(error)", icon: .warning)
                            .font(.footnote)
                            .foregroundStyle(CubbyTokens.warningInk)
                            .padding(.bottom, CubbyTokens.Space.sm)
                    }
                }
                .padding(.leading, CubbyTokens.Space.md)
                .padding(.trailing, CubbyTokens.Space.xs)
                .background(.bar, in: .rect(cornerRadius: CubbyTokens.Radius.tray))
                .overlay {
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray)
                        .strokeBorder(CubbyTokens.hairline)
                        .allowsHitTesting(false)
                }
                .padding(
                    .horizontal,
                    horizontalSizeClass == .compact ? CubbyTokens.Space.md : CubbyTokens.Space.xl
                )
                .padding(.bottom, CubbyTokens.Space.xs)
            }
        }
    }
#endif
