import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Three logical lines; text wraps at accessibility sizes instead of clipping.
struct RecordMachineryHeader: View {
    let model: MachineryModel
    let subject: EntityRef
    @Environment(AppModel.self) private var app
    @State private var showingPanel = false
    private typealias Words = FieldEnvelopePresentation

    static func inlineAction<Action>(_ actions: [Action]) -> Action? {
        actions.count == 1 ? actions.first : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            // A done record with no gaps collapses to its counts: "Done · Nothing is waiting on
            // this." contradicted the record's own Needs you row below it.
            if let read = model.read, read.stage == .done, read.gaps.items.isEmpty {
                countButton(read).foregroundStyle(.secondary)
            } else if let read = model.read {
                Text(Words.stageLine(read)).font(.subheadline.weight(.medium))
                WrappingFactsLayout(spacing: 4) {
                    if let gap = read.gaps.items.first {
                        if read.stage == .ended || read.stage == .done {
                            Text(Words.gapSentence(gap))
                        } else if let since = gap.since {
                            Text("Since \(Words.instant(since))")
                        }
                        if let action = Self.inlineAction(gap.actions) {
                            Button(action.label) {
                                Task { await model.act(app, subject: subject, field: nil, action: action) }
                            }
                            .disabled(model.pending)
                        }
                    } else {
                        Text(Words.noGapLabel)
                    }
                }
                .font(.caption)
                countButton(read)
            } else if model.output == nil && model.error == nil {
                ProgressView("Loading machinery").controlSize(.small)
            }
            if let absorbed = model.output?.absorbed {
                Text(Words.absorbedRecordNotice(absorbed.requested))
                RecordReferenceLink(
                    ref: RecordReference(
                        entity: subject.entity, id: absorbed.requested,
                        title:
                            "Open the \(EntityCatalog[subject.entity].singular.lowercased()) it merged into",
                        state: .merged(survivor: absorbed.survivor)))
            }
            if let notice = model.notice {
                Text(notice).font(.caption).accessibilityAddTraits(.updatesFrequently)
            }
            if let error = model.error {
                InlineLoadFailure(diagnostic: error) { await model.load(app, subject: subject) }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .buttonStyle(.borderless)
    }

    private func countButton(_ read: Machinery) -> some View {
        Button(Words.countLine(read)) { showingPanel = true }
            .font(.caption.monospaced()).monospacedDigit()
            .accessibilityHint("Opens machinery")
            .popover(isPresented: $showingPanel) {
                NavigationStack {
                    ScrollView {
                        MachineryPanel(model: model, subject: subject).padding()
                    }
                    .navigationTitle("Machinery")
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { showingPanel = false }.keyboardShortcut(.cancelAction)
                        }
                    }
                }
                #if os(macOS)
                    .frame(minWidth: 360, idealWidth: 480, minHeight: 320, idealHeight: 600)
                #endif
                .presentationCompactAdaptation(.sheet)
                .restorePresentationColorScheme()
            }
    }
}

struct MachineryListLine: View {
    let raw: JSONValue
    static func text(_ raw: JSONValue) -> String? {
        guard let value = raw["machinery"], value != .null,
            let read = try? value.decoded(MachineryListFields.self)
        else { return nil }
        // A finished record with no active gap or actor is machinery's quiet state.
        if read.stage == .done && read.firstGap == nil && read.nextActor == nil {
            return nil
        }
        return FieldEnvelopePresentation.listLine(read)
    }
    var body: some View {
        if let line = Self.text(raw) {
            Text(line)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
