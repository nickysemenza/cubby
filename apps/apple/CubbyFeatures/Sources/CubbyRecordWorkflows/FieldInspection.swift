import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import Observation
import SwiftUI

/// One field's explanation while someone is reading it: the loaded evidence, what is selected in
/// it, and any exception being drafted. It belongs to the inspector, not to a view, so a popover
/// can be pinned beside the record without losing any of it.
@MainActor
@Observable
package final class FieldInspection: Identifiable {
    /// A quality exception being written. Its presence is what "editing" means.
    struct ExceptionDraft: Hashable {
        var reason: DataExceptionReason?
        var note: String

        var canSave: Bool {
            reason != nil && !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    package let field: FieldDescriptor
    package let subject: EntityRef
    package let surface: String
    package let scope: EntityRef?
    private let displayedResult: FieldExplanationInputDisplayedResult?

    /// Send only the result shown by the opener. Assignments and controls always come from the fresh read.
    private static func snapshot(_ envelope: FieldEnvelope) -> FieldExplanationInputDisplayedResult? {
        guard let result = envelope.raw["result"] else { return nil }
        switch envelope.result {
        case .missing: return .missing(.init())
        case .live:
            guard let decision = result["decision"] else { return nil }
            return .live(.init(decision: decision))
        case .cached:
            guard let decision = result["decision"], let timestamp = result["computedAt"],
                let date = try? timestamp.decoded(Date.self)
            else { return nil }
            return .cached(.init(computedAt: date, decision: decision))
        case .unsupported: return nil
        }
    }
    /// False where an open editor already owns staging; the explanation is then read-only.
    package let allowsActions: Bool

    private(set) var explanation: FieldExplanationOutput?
    private(set) var raw: JSONValue?
    private(set) var rawLines: [RawEvidence.Line] = []
    private(set) var loadError: ErrorDiagnostic?
    private(set) var isLoading = false

    // What the reader has selected or typed.
    var checkFilter = QualityCheckFilter.all
    var check = MarkSelection()
    var evidenceQuery = ""
    var showsTechnicalDetails = false
    var showsRawEvidence = false
    var exceptionDrafts: [String: ExceptionDraft] = [:]

    private(set) var savingChecks: Set<String> = []
    private(set) var exceptionErrors: [String: ErrorDiagnostic] = [:]
    private(set) var authorityPending = false
    private(set) var authorityNotice: String?
    private(set) var authorityError: ErrorDiagnostic?

    /// Only the newest request may publish; an earlier one finishing late is dropped.
    @ObservationIgnored private var generation = 0

    package init(
        field: FieldDescriptor, subject: EntityRef, surface: String = "detail", scope: EntityRef? = nil,
        allowsActions: Bool = true, displayed: FieldEnvelope? = nil
    ) {
        self.displayedResult = displayed.flatMap(Self.snapshot)
        self.field = field
        self.subject = subject
        self.surface = surface
        self.scope = scope
        self.allowsActions = allowsActions
    }

    /// An entity without declared checks has nothing to ask the server.
    var notAssessed: Bool { field.key == DetailQualityModel.fieldKey && field.readKey == nil }

    var categoryDraft = false
    var hasDraft: Bool { categoryDraft || !exceptionDrafts.isEmpty }

    /// Opens the quality breakdown on one check.
    package func pick(check id: String) { check.lock(id) }

    func explains(_ other: FieldInspection) -> Bool {
        field.key == other.field.key && subject == other.subject && scope == other.scope
            && surface == other.surface
    }

    /// Whether a mutation of `keys` can change this evidence.
    func depends(on keys: Set<EntityKey>) -> Bool {
        let sources = (explanation?.sources ?? []).compactMap { $0.entity?.entityKind }
        return !keys.isDisjoint(with: [subject.entity] + sources)
    }

    func loadIfNeeded(_ appModel: AppModel) async {
        guard explanation == nil else { return }
        await load(appModel)
    }

    /// Reads the explanation again. What is on screen stays until the answer arrives, and stays
    /// marked as the previous reading when it does not.
    func load(_ appModel: AppModel) async {
        guard !notAssessed else { return }
        generation += 1
        let request = generation
        isLoading = true
        defer { if request == generation { isLoading = false } }
        do {
            let result = try await appModel.client.fieldExplanationWithRaw(
                subject: subject, field: field.key, surface: surface, scope: scope,
                displayedResult: displayedResult)
            try Task.checkCancellation()
            guard request == generation else { return }
            explanation = result.explanation
            raw = result.raw
            rawLines = RawEvidence.lines(result.raw)
            loadError = nil
        } catch  where error.isCancellation {
        } catch {
            guard request == generation, !Task.isCancelled else { return }
            loadError = appModel.handleInlineError(error, context: "detail.fieldExplanation")
        }
    }

    /// `fieldAuthority.apply` on a suggested field.
    func applyAuthority(_ action: FieldAuthorityChoice, _ appModel: AppModel) async {
        authorityPending = true
        authorityError = nil
        defer { authorityPending = false }
        do {
            _ = try await appModel.client.applyFieldAuthority(
                .init(
                    entity: .init(rawValue: subject.entity.rawValue), id: subject.id, field: field.key,
                    action: .init(rawValue: action.rawValue)))
            authorityNotice = action.notice
            appModel.recordEntityMutation(keys: [subject.entity])
            await load(appModel)
        } catch  where error.isCancellation {
        } catch {
            authorityError = appModel.handleInlineError(error, context: "fieldAuthority.apply")
        }
    }

    // MARK: Quality exceptions

    /// A failed save keeps the draft.
    func saveException(_ check: String, permitted: [DataExceptionReason], _ appModel: AppModel) async {
        guard let draft = exceptionDrafts[check], draft.canSave, let reason = draft.reason,
            permitted.contains(reason)
        else { return }
        await changeException(check, context: "detail.saveException", appModel) {
            _ = try await appModel.client.setDataException(
                .init(
                    entityId: self.subject.id, check: DataCheck(rawValue: check), reason: reason,
                    note: draft.note))
        }
    }

    func clearException(_ check: String, _ appModel: AppModel) async {
        await changeException(check, context: "detail.clearException", appModel) {
            _ = try await appModel.client.clearDataException(
                .init(entityId: self.subject.id, check: DataCheck(rawValue: check)))
        }
    }

    private func changeException(
        _ check: String, context: String, _ appModel: AppModel, _ write: () async throws -> Void
    ) async {
        guard !savingChecks.contains(check) else { return }
        savingChecks.insert(check)
        exceptionErrors[check] = nil
        defer { savingChecks.remove(check) }
        do {
            try await write()
            exceptionDrafts[check] = nil
            appModel.recordEntityMutation(keys: [subject.entity])
            await load(appModel)
        } catch  where error.isCancellation {
        } catch {
            exceptionErrors[check] = appModel.handleInlineError(error, context: context)
        }
    }
}

/// The actions a field's origin offers, mirroring web `FieldOriginLine`.
enum FieldAuthorityChoice: String, Hashable {
    case keep, clear, release

    static func offered(by origin: FieldOrigin) -> [FieldAuthorityChoice] {
        switch origin.holder {
        case .cubby:
            // A handed-back value is the member's: Keep takes it back, there is nothing to clear.
            return origin.released ? [.keep] : [.keep, .clear]
        case .person:
            return origin.apply == .auto && !origin.fillOnly ? [.release] : []
        case .open, .unrecognized:
            return []
        }
    }

    var label: String {
        switch self {
        case .keep: "Keep"
        case .clear: FieldEnvelopePresentation.vetoLabel
        case .release: FieldEnvelopePresentation.resetLabel
        }
    }

    var notice: String {
        switch self {
        case .keep: "Kept."
        case .clear: "Cleared. Cubby will try again."
        case .release: "Cubby decides this now. Your value stays until it finds a better one."
        }
    }
}

/// The explanations opened from one another: a source field explained from inside an explanation
/// goes on top, and Back returns to the one beneath exactly as it was left.
@MainActor
@Observable
package final class InspectionTrail: Identifiable {
    package private(set) var steps: [FieldInspection]

    package init(_ inspection: FieldInspection) {
        steps = [inspection]
    }

    package var current: FieldInspection { steps[steps.count - 1] }
    package var previous: FieldInspection? { steps.dropLast().last }

    /// Opens `inspection` on top, or returns to it when the trail already holds it.
    package func push(_ inspection: FieldInspection) {
        if let index = steps.firstIndex(where: { $0.explains(inspection) }) {
            steps.removeSubrange((index + 1)...)
        } else {
            steps.append(inspection)
        }
    }

    package func back() {
        if steps.count > 1 { steps.removeLast() }
    }
}

/// The place beside a record where an explanation can stay open. The record screen owns one and
/// says whether it has room; everything inside the record opens explanations through it.
@MainActor
@Observable
package final class InspectorDock {
    package private(set) var pinned: InspectionTrail?
    /// Whether the record is wide enough to seat the inspector as a column.
    package var hasRoom = false
    /// Told when the pinned field changes, so the next record can open on the same one.
    @ObservationIgnored package var onFieldChange: ((String?) -> Void)?

    package init() {}

    /// The docked explanation, while there is a column to show it in.
    package var visible: InspectionTrail? { hasRoom ? pinned : nil }

    package func pin(_ trail: InspectionTrail) {
        pinned = trail
        onFieldChange?(trail.steps.first?.field.key)
    }

    package func unpin() {
        pinned = nil
        onFieldChange?(nil)
    }

    /// Points the docked inspector at another field. An unsaved exception is never replaced: the
    /// new field opens on top of it, and Back returns to the draft.
    package func show(_ inspection: FieldInspection) {
        guard let pinned else { return pin(InspectionTrail(inspection)) }
        if pinned.steps.contains(where: \.hasDraft) || pinned.current.explains(inspection) {
            pinned.push(inspection)
        } else {
            pin(InspectionTrail(inspection))
        }
    }
}
