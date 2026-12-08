import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Two compact rows in one status strip: the stage and since-when line, then a tappable count pill
/// that opens the machinery panel. The strip is a sheet on the canvas and the pill a well inside it;
/// text wraps cleanly at every width and Dynamic Type size.
struct RecordMachineryHeader: View {
    let model: MachineryModel
    let subject: EntityRef
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var showingPanel = false
    private typealias Words = FieldEnvelopePresentation

    static func inlineAction<Action>(_ actions: [Action]) -> Action? {
        actions.count == 1 ? actions.first : nil
    }

    private var isLoading: Bool { model.read == nil && model.output == nil && model.error == nil }

    /// Whether the strip has anything to say, so a loaded record without a read draws no box.
    private var hasContent: Bool {
        model.read != nil || isLoading || model.output?.absorbed != nil || model.notice != nil
            || model.error != nil
    }

    var body: some View {
        if hasContent {
            lines
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.sm)
                .frame(maxWidth: .infinity, alignment: .leading)
                .sunroomSurface(.sheet)
        }
    }

    private var lines: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            // A done record with no gaps collapses to its counts: "Done · Nothing is waiting on
            // this." contradicted the record's own Needs you row below it.
            if let read = model.read, read.stage == .done, read.gaps.items.isEmpty {
                countButton(read)
            } else if let read = model.read {
                Text(Words.stageLine(read))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                    .frame(maxWidth: .infinity, alignment: .leading)
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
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
                            .foregroundStyle(CubbyTokens.interaction)
                            .disabled(model.pending)
                        }
                    } else {
                        Text(Words.noGapLabel)
                    }
                }
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                countButton(read)
            } else if isLoading {
                ProgressView("Loading machinery").controlSize(.small)
            }
            if let absorbed = model.output?.absorbed {
                Text(Words.absorbedRecordNotice(absorbed.requested)).font(.footnote)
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
        Button {
            showingPanel = true
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text(Words.countLine(read))
                    .font(.caption.monospaced()).monospacedDigit()
                    .multilineTextAlignment(.leading)
                Image(systemName: "chevron.forward")
                    .font(.caption2.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(CubbyTokens.foregroundSecondary)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, 3)
            .background(CubbyTokens.well, in: Capsule())
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: !dynamicTypeSize.isAccessibilitySize, vertical: true)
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
