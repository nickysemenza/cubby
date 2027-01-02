import CubbyKit
import Foundation
import Observation

struct WorkResearchFilter: Hashable {
    let view: WorkResearchInputView
    let entity: EntityKey?
    let query: String

    func input(page: Int) -> WorkResearchInput {
        let cleaned = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return .init(
            view: view, entity: entity.map { .init(rawValue: $0.rawValue) },
            query: cleaned.isEmpty ? nil : String(cleaned.prefix(200)), pageIndex: page, pageSize: 25
        )
    }
}

@Observable @MainActor
final class WorkResearchModel {
    typealias Row = WorkResearchOutputItemsItem
    typealias Fetch = (WorkResearchInput) async throws -> WorkResearchOutput
    typealias Send = (ProductResearchActionInput) async throws -> ProductResearchActionOut

    private(set) var rows: [Row] = []
    private(set) var total = 0
    private(set) var page = 0
    private(set) var isLoading = false
    private(set) var hasLoaded = false
    private(set) var error: String?
    private(set) var actionNotice: String?
    private(set) var actionError: String?
    private(set) var isSending = false

    @ObservationIgnored private var currentFilter: WorkResearchFilter?
    @ObservationIgnored private var requestID = UUID()
    @ObservationIgnored private var session: Int?

    var hasNextPage: Bool { (page + 1) * 25 < total }

    var storeCounts: [WorkResearchStoreGroup: Int] {
        rows.reduce(into: [:]) { counts, row in
            if let store = row.storeGroup { counts[store, default: 0] += 1 }
        }
    }

    func load(
        _ filter: WorkResearchFilter, page requestedPage: Int? = nil, session: Int, fetch: Fetch
    ) async {
        guard !Task.isCancelled else { return }
        let sameScope = currentFilter == filter && self.session == session
        let page = sameScope ? requestedPage ?? self.page : 0
        if !sameScope {
            rows = []
            total = 0
            self.page = 0
            hasLoaded = false
            actionNotice = nil
            actionError = nil
            currentFilter = filter
            self.session = session
        }
        let request = UUID()
        requestID = request
        isLoading = true
        error = nil
        defer {
            if requestID == request { isLoading = false }
        }

        do {
            let result = try await fetch(filter.input(page: page))
            guard requestID == request, !Task.isCancelled else { return }
            if page > 0, result.items.isEmpty {
                await load(filter, page: 0, session: session, fetch: fetch)
                return
            }
            rows = result.items
            total = result.totalCount
            self.page = page
            hasLoaded = true
        } catch {
            guard requestID == request, !Task.isCancelled else { return }
            self.error = error.userMessage
        }
    }

    func perform(
        _ action: WorkResearchPresentedAction, record: WorkResearchRecordID, send: Send
    ) async -> Bool {
        guard !isSending, let row = rows.first(where: { $0.recordID == record }),
            row.presentedActions.contains(action)
        else { return false }

        let capturedSession = session
        isSending = true
        actionNotice = nil
        actionError = nil
        defer { isSending = false }

        do {
            let response = try await send(action.input)
            guard !Task.isCancelled, capturedSession == session else { return false }
            guard response.accepted else {
                actionError = "Research changed. Refresh to see the available actions."
                return false
            }
            switch action.input.action {
            case .openStore:
                actionNotice = "Sent to Chrome on \(action.deviceLabel ?? "your connected device")."
            case .approveSite: actionNotice = "Site approved. Cubby will check for access."
            case .retry: actionNotice = "Retry requested."
            case .unrecognized:
                actionError = "Research action is no longer recognized. Refresh to try again."
                return false
            }
            return true
        } catch {
            guard !Task.isCancelled, capturedSession == session else { return false }
            actionError = error.userMessage
            return false
        }
    }
}

struct WorkResearchRecordID: Hashable {
    let entity: String
    let code: String
}

struct WorkResearchStoreGroup: Hashable {
    let host: String
    let account: String
}

struct WorkResearchPresentedAction: Equatable, Identifiable {
    let input: ProductResearchActionInput
    let label: String
    let deviceLabel: String?

    var id: String { "\(input.runId):\(input.action.rawValue)" }
}

extension WorkResearchOutputItemsItem {
    var recordID: WorkResearchRecordID { .init(entity: entity.rawValue, code: id) }

    var storeGroup: WorkResearchStoreGroup? {
        guard let handoff, !handoff.host.isEmpty, !handoff.accountId.isEmpty else { return nil }
        let host = handoff.host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return .init(
            host: host.hasPrefix("www.") ? String(host.dropFirst(4)) : host,
            account: handoff.accountId
        )
    }

    var latestAttempt: WorkResearchOutputItemsItemAttemptsItem? { attempts.max { $0.at < $1.at } }

    var presentedActions: [WorkResearchPresentedAction] {
        actions.compactMap { action in
            let device = handoff.flatMap { UUID(uuidString: $0.deviceId) == nil ? nil : $0.deviceId }
            switch action.id {
            case .openStore where device == nil, .approveSite where device == nil, .unrecognized: return nil
            case .openStore, .approveSite, .retry:
                return WorkResearchPresentedAction(
                    input: .init(
                        runId: action.runId, action: action.id,
                        deviceId: action.id == .retry ? nil : device),
                    label: action.label, deviceLabel: handoff?.deviceLabel
                )
            }
        }
    }
}

extension WorkResearchOutputItemsItemEvidenceItem {
    var safeURL: URL? {
        guard let parsed = URLComponents(string: url),
            parsed.scheme?.lowercased() == "https",
            parsed.host?.lowercased() == host.lowercased(),
            parsed.user == nil, parsed.password == nil, parsed.port == nil
        else { return nil }
        return parsed.url
    }
}
