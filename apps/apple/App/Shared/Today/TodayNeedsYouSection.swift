import CubbyKit
import SwiftUI

/// Today's Needs you rows: the kind filter, then the report's rows in the server's order, then
/// paging and failures. Drawn as section content on iPhone and as a Mac Today group.
struct TodayNeedsYouRows: View {
    let model: TodayNeedsYouModel
    /// Runs a row's write; nil (previews) draws the write controls inert.
    var onWrite: ((TodayRowWrite, TodayRow) -> Void)?

    var body: some View {
        if model.kinds.count > 1 || model.kind != nil { filter }
        switch model.rows {
        case .loading:
            LoadingIndicator(label: "Loading Needs you")
                .frame(minHeight: FieldGuideTokens.touchTarget, alignment: .leading)
        case .failed(let message):
            InlineLoadFailure(message: message, isRetrying: model.isLoading) { await model.refresh() }
        case .loaded(let rows):
            if rows.isEmpty {
                Text("Nothing needs you").font(.callout).foregroundStyle(.secondary)
            }
            ForEach(rows, id: \.id) { row in
                TodayNeedsYouRow(
                    row: row, busy: model.busyRowID == row.id, disabled: model.busyRowID != nil,
                    onWrite: onWrite.map { run in { run($0, row) } })
            }
            if model.nextCursor != nil {
                Button("Show more") { Task { await model.loadMore() } }
                    .buttonStyle(.borderless)
                    .disabled(model.isLoadingMore || model.isLoading)
                    .accessibilityIdentifier("today.needsYou.more")
            }
        }
        if let error = model.refreshError {
            InlineLoadFailure(message: error, isRetrying: model.isLoading) { await model.refresh() }
        }
        if let failure = model.actionError {
            ActionFailureNotice(message: failure)
        }
    }

    private var filter: some View {
        Picker(
            "Show",
            selection: Binding(get: { model.kind }, set: { kind in Task { await model.show(kind) } })
        ) {
            Text("All \(ValueFormat.count(Double(model.total)))").tag(TodayKind?.none)
            ForEach(options, id: \.kind) { option in
                Label(
                    "\(option.kind.label) \(ValueFormat.count(Double(option.count)))",
                    systemImage: option.kind.symbol
                )
                .tag(TodayKind?.some(option.kind))
            }
        }
        .pickerStyle(.menu)
        .accessibilityIdentifier("today.needsYou.filter")
    }

    /// The kinds with rows, plus the selected kind once its last row leaves.
    private var options: [(kind: TodayKind, count: Int)] {
        let kinds = model.kinds
        guard let kind = model.kind, !kinds.contains(where: { $0.kind == kind }) else { return kinds }
        return kinds + [(kind, 0)]
    }
}

/// One Needs you row: what waits and since when, the lines accepting writes, and one primary
/// action. Accept runs only the one-tap writes the server offers; every other row opens its
/// record here or its review surface on web.
struct TodayNeedsYouRow: View {
    let row: TodayRow
    var busy = false
    var disabled = false
    var onWrite: ((TodayRowWrite) -> Void)?
    @Environment(AppModel.self) private var appModel

    var body: some View {
        let plan = TodayRowPlan(row)
        VStack(alignment: .leading, spacing: FieldGuideTokens.Space.sm) {
            RecordListRow(title: row.title, symbol: plan.kind.symbol) {
                Text(([plan.kind.label] + [row.detail].compactMap { $0 }).joined(separator: " · "))
            } rail: {
                DateDisplay(date: row.since, compact: true)
            } supplement: {
                EmptyView()
            }
            .accessibilityElement(children: .combine)
            if !row.effect.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Accepting writes")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    ForEach(row.effect, id: \.self) { line in
                        Text(line).font(.callout).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            actions(plan)
        }
        .padding(.vertical, FieldGuideTokens.Space.xs)
        .accessibilityIdentifier("today.needsYou.\(row.id)")
    }

    @ViewBuilder private func actions(_ plan: TodayRowPlan) -> some View {
        HStack(spacing: FieldGuideTokens.Space.lg) {
            if busy {
                ProgressView().controlSize(.small)
                Text("Saving…").font(.callout).foregroundStyle(.secondary)
            } else if let accept = plan.accept {
                Button(plan.acceptLabel) { onWrite?(accept) }
                    .fontWeight(.semibold)
                    .accessibilityLabel("\(plan.acceptLabel): \(row.title)")
                if let dismiss = plan.dismiss {
                    Button("Dismiss") { onWrite?(dismiss) }
                        .accessibilityLabel("Dismiss: \(row.title)")
                }
                open(plan, primary: false)
            } else {
                open(plan, primary: true)
                if let dismiss = plan.dismiss {
                    Button("Dismiss") { onWrite?(dismiss) }
                        .accessibilityLabel("Dismiss: \(row.title)")
                }
            }
        }
        .font(.callout)
        // Each control takes only its own tap inside the List row.
        .buttonStyle(.borderless)
        .disabled(disabled)
        .frame(minHeight: FieldGuideTokens.touchTarget, alignment: .leading)
    }

    @ViewBuilder private func open(_ plan: TodayRowPlan, primary: Bool) -> some View {
        switch plan.destination {
        case .record(let key, let id):
            Button(plan.edits && primary ? "Review" : "Open") {
                appModel.navigator.openRecord(RecordSelection(key: key, id: id))
            }
            .fontWeight(primary ? .semibold : .regular)
            .accessibilityLabel("\(plan.edits && primary ? "Review" : "Open"): \(row.title)")
        case .web(let path, let query, let fragment):
            OpenOnWebButton(target: .route(path: path, query: query, fragment: fragment)) {
                Label(
                    "\(plan.edits ? "Review" : "Open") \(plan.kind.label.lowercased()) on web",
                    systemImage: "safari"
                )
                .fontWeight(primary ? .semibold : .regular)
            }
        case nil:
            EmptyView()
        }
    }
}

extension PreviewFixtures {
    /// A synthetic Today report covering a one-tap accept, a task, a web review and a record row.
    static let sampleTodayNeedsYou: OutputTodayNeedsYouPage = {
        let json = """
            {"rows":[
              {"id":"task:TSK-2345","kind":"overdue_task","tier":"overdue","since":"2026-09-08T16:00:00.000Z",
               "subject":{"entity":"task","id":"TSK-2345","label":"Replace furnace filter"},
               "title":"Replace furnace filter","detail":"3 days late","effect":["Marks the task done"],
               "actions":["accept","open","skip"],"open":{"to":"/TSK-2345"},"source":{"taskId":"TSK-2345"}},
              {"id":"booking:FTX-2345","kind":"booking","tier":"money","since":"2026-09-10T18:52:00.000Z",
               "subject":{"entity":"financial-transaction","id":"FTX-2345","label":"Sample Market"},
               "title":"Sample Market receipt","detail":"$42.18","effect":[],
               "actions":["edit","open","skip"],
               "open":{"to":"/finance/transactions","search":{"booking":"FTX-2345"}},
               "source":{"financialTransactionId":"FTX-2345"}},
              {"id":"suggestion:SUG-2345","kind":"suggestion","tier":"other","since":"2026-09-09T12:00:00.000Z",
               "subject":{"entity":"product","id":"PRD-2345","label":"Sample Product"},
               "title":"Sample Product","detail":"Brand","effect":["Sets Brand to Sample Brand"],
               "actions":["accept","reject","edit","open","skip"],"open":{"to":"/PRD-2345"},
               "source":{"suggestionId":"SUG-2345","fingerprint":"fp-synthetic"}},
              {"id":"hold:RUN-2345","kind":"member_hold","tier":"other","since":"2026-09-10T09:00:00.000Z",
               "subject":{"entity":"run","id":"RUN-2345","label":"Sample import"},
               "title":"Sample import","detail":"Your call","effect":[],
               "actions":["open","skip"],"open":{"to":"/RUN-2345"},"source":{"cluster":"run:RUN-2345"}}
            ],
            "counts":{"overdue_task":1,"aging_evidence":0,"booking":1,"statement_match":0,"transfer_pair":0,
              "product_merge":0,"duplicate_claim":0,"suggestion":1,"member_hold":1,"shelf_triage":0},
            "total":4,"nextCursor":null,"generatedAt":"2026-09-11T12:00:00.000Z"}
            """
        return decode(json)
    }()
}

#Preview("Needs you", traits: .modifier(SignedInPreview())) {
    List {
        Section("Needs you") {
            TodayNeedsYouRows(model: TodayNeedsYouModel(preview: PreviewFixtures.sampleTodayNeedsYou))
        }
    }
}

#Preview("Needs you — empty, failed", traits: .modifier(SignedInPreview())) {
    List {
        Section("Empty") {
            TodayNeedsYouRows(
                model: TodayNeedsYouModel(
                    preview: OutputTodayNeedsYouPage(
                        rows: [], counts: [:], total: 0, nextCursor: nil, generatedAt: .now)))
        }
        Section("Failed") {
            TodayNeedsYouRows(
                model: TodayNeedsYouModel(preview: nil, failure: "The server returned an error."))
        }
        Section("Refused write") {
            TodayNeedsYouRows(
                model: TodayNeedsYouModel(
                    preview: PreviewFixtures.sampleTodayNeedsYou,
                    actionError: "This Suggestion is no longer pending."))
        }
    }
}
