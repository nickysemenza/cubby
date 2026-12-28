import CubbyAPI
import CubbyAPISupport
import CubbyAppServices
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import Foundation
import Observation

/// Keeps the last applied spending-classification undo receipt per Product Category so closing
/// and reopening the review sheet still offers Undo.
@MainActor
enum CategorySpendingUndoCache {
    static var receipts: [String: SpendingClassificationReviewApplyInputRequest] = [:]
}

/// One member's unsaved change to a category's spending mapping and parent: what they picked,
/// the preview of exactly that, and the last saved change they may undo.
///
/// Every edit moves `revision`. A preview or a save answers for the revision it was sent with, so
/// one that lands after a newer edit can neither show itself as that edit's preview nor mark it
/// saved.
@MainActor
@Observable
final class CategorySpendingDraft {
    enum ParentChange: Equatable {
        case untouched
        case root
        case parent(EntityPick)
    }

    enum Work: Equatable {
        case previewing
        case saving
        case undoing
    }

    /// A preview with the request it was made from: saving sends that request, never a rebuilt one.
    struct Review {
        let request: SpendingClassificationReviewInputRequest
        let preview: SpendingClassificationReviewPreview
    }

    let categoryID: String
    private(set) var mode: SpendingCategoryMappingMode
    private(set) var selectedCategory: EntityPick?
    /// Whether the member explicitly changed the parent category; untouched is not sent.
    private(set) var parentChange: ParentChange = .untouched
    private(set) var dirty = false
    private(set) var review: Review?
    private(set) var work: Work?
    private(set) var failure: String?
    private(set) var savedMessage: String?
    private(set) var undoReceipt: SpendingClassificationReviewApplyInputRequest?
    @ObservationIgnored private var revision = 0

    init(row: EntityRow) {
        categoryID = row.id
        (mode, selectedCategory) = Self.saved(in: row)
        undoReceipt = CategorySpendingUndoCache.receipts[row.id]
    }

    /// Shows what a newer read of the category says is saved, unless the member has edits of their
    /// own. After Undo the form would otherwise still hold the change that was undone.
    func follow(_ row: EntityRow) {
        guard row.id == categoryID, !busy, !hasUnsavedEdits else { return }
        (mode, selectedCategory) = Self.saved(in: row)
    }

    private static func saved(in row: EntityRow) -> (SpendingCategoryMappingMode, EntityPick?) {
        let mode = SpendingCategoryMappingMode(
            rawValue: row.raw.recordValue("spendingCategoryMode")?.stringValue ?? "inherit")
        guard mode == .mapped, let id = row.raw.recordValue("spendingCategoryId")?.stringValue else {
            return (mode, nil)
        }
        let name = row.raw.recordValue("spendingCategoryName")?.stringValue
        return (mode, EntityPick(id: id, title: name ?? id))
    }

    var busy: Bool { work != nil }
    var canPreview: Bool { !busy && (mode != .mapped || selectedCategory != nil) }
    var hasUnsavedEdits: Bool { dirty || review != nil }
    /// Undo replaces the mapping the member is editing, so it waits for their edits to be saved or
    /// discarded.
    var canUndo: Bool { undoReceipt != nil && !busy && !hasUnsavedEdits }

    // MARK: Edits

    func setMode(_ next: SpendingCategoryMappingMode) {
        guard next != mode else { return }
        mode = next
        if next != .mapped { selectedCategory = nil }
        edited()
    }

    func setCategory(_ pick: EntityPick?) {
        selectedCategory = pick
        edited()
    }

    func setParent(_ change: ParentChange) {
        if case .parent(let pick) = change, pick.id == categoryID { return }
        parentChange = change
        edited()
    }

    private func edited() {
        revision += 1
        dirty = true
        review = nil
        savedMessage = nil
        failure = nil
    }

    // MARK: Requests

    private var request: SpendingClassificationReviewInputRequest {
        let parent: NativeField<ProductCategoryShortcode?> =
            switch parentChange {
            case .untouched: .absent
            case .root: .value(nil)
            case .parent(let pick): .value(ProductCategoryShortcode(pick.id))
            }
        return .productCategory(
            SpendingClassificationReviewInputProductCategoryInput(
                productCategoryId: ProductCategoryShortcode(categoryID),
                parentId: parent,
                spendingCategoryMode: mode,
                spendingCategoryId: mode == .mapped
                    ? .value(selectedCategory.map { SpendingCategoryShortcode($0.id) })
                    : .value(nil)
            ))
    }

    func loadPreview(client: CubbyClient) async {
        guard canPreview else { return }
        let submitted = (request: request, revision: revision)
        work = .previewing
        failure = nil
        savedMessage = nil
        defer { work = nil }
        do {
            let preview = try await client.previewSpendingClassification(
                .init(request: submitted.request))
            guard submitted.revision == revision else { return }
            review = Review(request: submitted.request, preview: preview)
        } catch {
            guard !Task.isCancelled, submitted.revision == revision else { return }
            failure = error.userMessage
        }
    }

    /// Save the previewed change. True when the server accepted it, whether or not the member has
    /// edited since.
    func save(client: CubbyClient) async -> Bool {
        guard let review, !busy else { return false }
        return await apply(
            .init(request: review.request, fingerprint: review.preview.fingerprint),
            as: .saving, client: client)
    }

    func undo(client: CubbyClient) async -> Bool {
        guard canUndo, let undoReceipt else { return false }
        return await apply(undoReceipt, as: .undoing, client: client)
    }

    private func apply(
        _ input: SpendingClassificationReviewApplyInputRequest, as kind: Work, client: CubbyClient
    ) async -> Bool {
        let submitted = revision
        work = kind
        failure = nil
        defer { work = nil }
        do {
            let result = try await client.applySpendingClassification(input)
            // The receipt answers for what the server saved, so it is kept even when the draft has
            // moved on.
            undoReceipt = kind == .undoing ? nil : result.undo.flatMap(Self.reverse)
            CategorySpendingUndoCache.receipts[categoryID] = undoReceipt
            if submitted == revision {
                review = nil
                dirty = false
                // The move is done, or undone: sending it again would repeat it.
                parentChange = .untouched
                savedMessage =
                    !result.applied ? "No changes" : kind == .undoing ? "Change undone" : "Saved"
            }
            return true
        } catch {
            if !Task.isCancelled { failure = error.userMessage }
            return false
        }
    }

    private static func reverse(_ input: SpendingClassificationReviewApplyInput)
        -> SpendingClassificationReviewApplyInputRequest?
    {
        switch input.request {
        case .productCategory(let value):
            .init(
                request: .productCategory(
                    SpendingClassificationReviewInputProductCategoryInput(
                        productCategoryId: value.productCategoryId,
                        parentId: value.parentId,
                        spendingCategoryMode: value.spendingCategoryMode,
                        spendingCategoryId: .value(value.spendingCategoryId)
                    )),
                fingerprint: input.fingerprint)
        default:
            nil
        }
    }
}
