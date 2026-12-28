import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import Foundation

/// What a generic Summary layout can say about a record, projected once from its manifest and
/// row: the declared summary figures, short property facts, the notes, its own photos, its dated
/// milestones and its summary reports. Nothing here invents a metric; every value is a field the
/// Full Record shows, formatted by the same `EntityFieldValue` rules.
struct EntitySummaryFacts {
    let figures: [SummaryFigure]
    let factLines: [ReceiptLine]
    let notes: String?
    let gallery: [PhotoAttachment]
    let photos: [SummaryPhoto]
    let milestones: [SummaryMilestone]
    let reports: [(id: String, title: String, slot: ReportSlot)]
    /// A currency total the record declares (a purchase's total), for a receipt's last line.
    let totalLine: ReceiptLine?
    /// Summary fields holding a value the household has not confirmed yet.
    let unconfirmedCount: Int

    private static let notesKeys: Set<String> = ["notes", "description", "story", "headnote", "summary"]
    private static let auditKeys: Set<String> = ["createdAt", "updatedAt", "deletedAt"]
    private static let totalKeys = ["total", "statedTotal", "totalAmount", "amount", "grandTotal"]

    init(descriptor: EntityDescriptor, row: EntityRow, now: Date = .now) {
        let presentation = descriptor.presentation
        let summaryFields: [(title: String, field: FieldDescriptor)] = presentation.summarySlots.compactMap {
            slot in
            guard case .fields(let keys) = slot.kind, keys.count == 1, let field = descriptor.field(keys[0])
            else { return nil }
            return (slot.title, field)
        }
        // Only quantities deserve a large figure. Dates, links and text need room to wrap.
        let figures: [SummaryFigure] = summaryFields.compactMap { title, field in
            guard field.kind == .number || field.format == "currency" || field.format == "signedCurrency"
            else { return nil }
            guard field.displayApplicabilityRefusal(in: row.raw) == nil,
                let text = Self.text(field, row)
            else { return nil }
            return SummaryFigure(title, value: text, id: field.key, icon: field.icon)
        }
        self.figures = figures

        let fieldKeys = presentation.detailSections.flatMap { section -> [String] in
            guard case .fields(let keys) = section.kind else { return [] }
            return keys
        }
        let notesField = fieldKeys.lazy.compactMap(descriptor.field).first { field in
            Self.notesKeys.contains(field.key) || field.controlKind == .textarea
        }
        notes = notesField.flatMap { field in
            field.surfaceValue(in: row.raw, surface: "detail")?.stringValue
        }.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }

        let layout = presentation.detailSummaryLayout
        let figureLimit = layout == .fieldNote || layout == .shelf ? 5 : 4
        var shown = Set(figures.prefix(figureLimit).map(\.id)).union(notesField.map { [$0.key] } ?? [])
        shown.insert(descriptor.titleField)
        if let state = presentation.recordState, descriptor.recordState(in: row.raw) != nil {
            shown.insert(state.field)
        }
        if let kind = presentation.recordKind, descriptor.recordKind(in: row.raw) != nil {
            shown.insert(kind)
        }
        let totalField = Self.totalKeys.lazy.compactMap(descriptor.field).first { field in
            field.format == "currency" || field.format == "signedCurrency"
        }
        totalLine = totalField.flatMap { field in
            Self.text(field, row).map {
                ReceiptLine(id: field.key, label: field.label, amount: $0, kind: .total, icon: field.icon)
            }
        }

        if layout == .receipt, let totalField {
            shown.insert(totalField.key)
        }
        let ordered = summaryFields.map { $0.field.key } + fieldKeys
        factLines = ordered.compactMap { key -> ReceiptLine? in
            guard shown.insert(key).inserted, !Self.auditKeys.contains(key),
                let field = descriptor.field(key),
                field.kind != .json || field.format != nil,
                field.displayApplicabilityRefusal(in: row.raw) == nil,
                let text = Self.text(field, row)
            else { return nil }
            return ReceiptLine(id: key, label: field.label, amount: text, icon: field.icon)
        }

        let gallery = DetailHeroMedia.gallery(descriptor: descriptor, row: row)
        self.gallery = gallery
        let coverURL: URL? =
            if let hero = DetailHeroMedia.heroPhoto(descriptor: descriptor, row: row),
                case .remote(let url) = hero.source
            {
                url
            } else {
                nil
            }
        photos = gallery.compactMap { photo in
            guard case .remote(let url) = photo.source else { return nil }
            return SummaryPhoto(
                id: photo.id, url: photo.originalURL ?? url, label: photo.filename,
                cutoutURL: photo.transparentURL, isCover: photo.isCover,
                cutoutIsCover: photo.isCover && coverURL != nil && coverURL == photo.transparentURL)
        }

        milestones = descriptor.fields.compactMap { field -> SummaryMilestone? in
            guard field.showInDetail, !Self.auditKeys.contains(field.key),
                let string = EntityFieldValue.dateValue(in: row.raw, field: field, surface: "detail"),
                let date = DatePresentation.parse(string)
            else { return nil }
            return SummaryMilestone(
                id: field.key, label: field.label, date: date, isDone: date <= now, icon: field.icon)
        }

        reports = presentation.summarySlots.compactMap { slot in
            guard case .report(let raw) = slot.kind,
                let report = ReportSlot.allCases.first(where: { $0.rawValue == raw })
            else { return nil }
            return (slot.id, slot.title, report)
        }

        unconfirmedCount = Self.unconfirmedCount(descriptor: descriptor, row: row)
    }

    /// Single-field summary cells holding a value the household could confirm but has not.
    static func unconfirmedCount(descriptor: EntityDescriptor, row: EntityRow) -> Int {
        descriptor.presentation.summarySlots.reduce(0) { count, slot in
            guard case .fields(let keys) = slot.kind, keys.count == 1,
                let envelope = FieldEnvelope.of(row.raw, key: keys[0]),
                case .editable(_, let canConfirm, _) = envelope.controls, canConfirm,
                envelope.result.value != nil
            else { return count }
            return count + 1
        }
    }

    private static func text(_ field: FieldDescriptor, _ row: EntityRow) -> String? {
        if field.reference?.multiple == true,
            let items = field.surfaceValue(in: row.raw, surface: "detail")?.arrayValue
        {
            return items.isEmpty ? nil : ValueFormat.count(items.count)
        }
        let text =
            FieldEnvelopePresentation.allocatedReferenceLabel(
                in: row.raw, field: field, naming: ReferenceTitleStore.shared.name)
            ?? EntityFieldValue.text(in: row.raw, field: field, surface: "detail")
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return text
    }

    /// A milestone track needs a span: at least two dated facts.
    var arc: (start: Date, end: Date, milestones: [SummaryMilestone])? {
        guard milestones.count >= 2, let first = milestones.map(\.date).min(),
            let last = milestones.map(\.date).max(), last > first
        else { return nil }
        return (first, last, milestones)
    }
}
