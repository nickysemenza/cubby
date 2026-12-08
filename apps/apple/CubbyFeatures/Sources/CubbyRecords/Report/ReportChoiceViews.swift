import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// One server-worded decision on a `records` block: its ranked suggestions, an option picker, and
/// whatever the chosen option asks for (a record from the entity picker, a written reason, a Source
/// per Distinct-from record). The
/// answers live with the block (`ReportChoiceAnswers`); nothing is preselected, even for a single
/// exact suggestion, so the person's tap is what answers.
struct ReportChoiceView: View {
    let choice: ReportPresentation.Choice
    @Binding var answers: ReportChoiceAnswers
    var disabled = false
    @State private var picking = false

    private var option: ReportPresentation.Choice.Option? {
        choice.options.first { $0.id == answers.answer(for: choice.id)?.optionID }
    }

    private var optionBinding: Binding<String?> {
        Binding(
            get: { answers.answer(for: choice.id)?.optionID },
            set: { answers.choose(choice, optionID: $0) })
    }

    private var textBinding: Binding<String> {
        Binding(
            get: { answers.answer(for: choice.id)?.text ?? "" },
            set: { answers.write(choice, text: $0) })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: FieldGuideTokens.Space.xs) {
            // Ranked suggestions are selectable record chips, as web's inline choices: the chosen
            // one stays marked, and a mixed-kind group names each chip's type.
            let mixedKinds = Set(choice.suggestions.map(\.entity)).count > 1
            ForEach(choice.suggestions) { suggestion in
                let answer = answers.answer(for: choice.id)
                let chosen = answer?.optionID == suggestion.optionID && answer?.pickID == suggestion.recordID
                VStack(alignment: .leading, spacing: 2) {
                    if let entity = EntityKey(rawValue: suggestion.entity) {
                        SelectableEntityChip(
                            reference: RecordReference(
                                entity: entity, id: suggestion.recordID, title: suggestion.name),
                            selected: chosen, showsTypeCode: mixedKinds,
                            badge: suggestion.badges.joined(separator: " · "), disabled: disabled
                        ) {
                            answers.pick(choice, optionID: suggestion.optionID, id: suggestion.recordID)
                        }
                        .accessibilityHint(suggestion.label)
                        .accessibilityIdentifier("report.choice.suggest.\(choice.id).\(suggestion.recordID)")
                    } else {
                        Button(suggestion.label) {
                            answers.pick(choice, optionID: suggestion.optionID, id: suggestion.recordID)
                        }
                        .buttonStyle(.bordered)
                        .disabled(disabled)
                        .accessibilityAddTraits(chosen ? .isSelected : [])
                        .accessibilityIdentifier("report.choice.suggest.\(choice.id).\(suggestion.recordID)")
                    }
                    if let subtitle = suggestion.subtitle {
                        Text(subtitle).font(.fieldGuideLabel).foregroundStyle(.secondary)
                    }
                }
            }
            Picker(choice.label, selection: optionBinding) {
                Text("Choose…").tag(String?.none)
                ForEach(choice.options) { option in
                    Text(option.label).tag(Optional(option.id))
                }
            }
            .disabled(disabled)
            .accessibilityIdentifier("report.choice.\(choice.id)")
            if let pick = option?.pick, let entity = EntityKey(rawValue: pick.entity) {
                Button {
                    picking = true
                } label: {
                    LabeledContent {
                        if let id = answers.answer(for: choice.id)?.pickID {
                            StoredRecordSelection(id: id, entity: entity)
                                .foregroundStyle(FieldGuideTokens.graphite)
                        } else {
                            Text("None").foregroundStyle(.secondary)
                        }
                    } label: {
                        Label {
                            Text(pick.label)
                        } icon: {
                            Image(systemName: ActionOutcome.link.symbol)
                                .foregroundStyle(ActionOutcome.link.ink)
                        }
                    }
                    .frame(minHeight: FieldGuideTokens.touchTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(disabled)
                .accessibilityIdentifier("report.choice.pick.\(choice.id)")
                .sheet(isPresented: $picking) {
                    EntityPickerSheet(
                        target: entity, selected: [answers.answer(for: choice.id)?.pickID].compactMap { $0 }
                    ) { picks in
                        guard let picked = picks.first, let optionID = self.option?.id else { return }
                        answers.pick(choice, optionID: optionID, id: picked.id)
                    }
                }
            }
            if let hint = option?.hint {
                Text(hint).font(.fieldGuideLabel).foregroundStyle(.secondary)
            }
            if let label = option?.text {
                TextField(label, text: textBinding, axis: .vertical)
                    .textFieldStyle(.roundedBorder)
                    .disabled(disabled)
                    .accessibilityIdentifier("report.choice.text.\(choice.id)")
            }
            ForEach(option?.distinctFrom ?? []) { record in
                sourceFields(record)
            }
        }
    }

    /// The Source for one Distinct-from record. Each field keeps a visible label, since a
    /// placeholder disappears once typing starts.
    private func sourceFields(_ record: ReportPresentation.Choice.Option.Record) -> some View {
        let url = sourceBinding(record, \.url)
        let quote = sourceBinding(record, \.quote)
        let feedback = ReportChoiceAnswers.sourceFeedback(url: url.wrappedValue, quote: quote.wrappedValue)
        return VStack(alignment: .leading, spacing: FieldGuideTokens.Space.xs) {
            Text("Show with a Source how this differs from \(record.name)")
                .font(.fieldGuideLabel).foregroundStyle(.secondary)
            Text("Source URL for \(record.name)").font(.fieldGuideLabel)
            TextField("Source URL for \(record.name)", text: url)
                .labelsHidden()
                .textFieldStyle(.roundedBorder)
                .textContentType(.URL)
                #if os(iOS)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                #endif
                .autocorrectionDisabled()
                .disabled(disabled)
                .accessibilityIdentifier("report.choice.source.url.\(choice.id).\(record.id)")
            if let error = feedback.url {
                Text(error).font(.fieldGuideLabel).foregroundStyle(FieldGuideTokens.destructive)
            }
            Text("Quoted difference from \(record.name)").font(.fieldGuideLabel)
            TextField("Quoted difference from \(record.name)", text: quote, axis: .vertical)
                .labelsHidden()
                .textFieldStyle(.roundedBorder)
                // A quote is verbatim source text.
                .autocorrectionDisabled()
                .disabled(disabled)
                .accessibilityIdentifier("report.choice.source.quote.\(choice.id).\(record.id)")
            Text(feedback.quote ?? feedback.quoteLength)
                .font(.fieldGuideLabel)
                .foregroundStyle(feedback.quote == nil ? Color.secondary : FieldGuideTokens.destructive)
        }
    }

    private func sourceBinding(
        _ record: ReportPresentation.Choice.Option.Record,
        _ field: WritableKeyPath<ReportChoiceAnswers.Source, String>
    ) -> Binding<String> {
        Binding(
            get: {
                answers.answer(for: choice.id)?.distinctFrom.first { $0.recordID == record.id }?[
                    keyPath: field] ?? ""
            },
            set: { value in
                guard
                    var source = answers.answer(for: choice.id)?.distinctFrom.first(where: {
                        $0.recordID == record.id
                    })
                else { return }
                source[keyPath: field] = value
                answers.writeSource(choice, recordID: record.id, url: source.url, quote: source.quote)
            })
    }
}

/// A block's own choices, its progress sentence and its one command. The command asks the
/// server's confirmation first, is available only while every required choice is answered, the
/// answers assemble a body the commit accepts, and the server allows it; it sends exactly that body.
struct ReportFormFooterView: View {
    let form: ReportPresentation.Form
    let rowChoices: [ReportPresentation.Choice]
    @Binding var answers: ReportChoiceAnswers
    let model: ReportSlotModel
    @State private var confirming = false

    private var busy: Bool { model.busyActionID != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: FieldGuideTokens.Space.sm) {
            if let reason = form.disabledReason {
                Text(reason).font(.footnote).foregroundStyle(.secondary)
            } else {
                ForEach(form.choices) { choice in
                    ReportChoiceView(choice: choice, answers: $answers, disabled: busy)
                }
                Text(answers.progressText(form: form, rowChoices: rowChoices))
                    .font(.footnote).foregroundStyle(.secondary)
                if let unsendable = answers.unsendableText(form: form, rowChoices: rowChoices) {
                    Text(unsendable).font(.footnote).foregroundStyle(FieldGuideTokens.destructive)
                }
                Button(busy ? "Importing…" : form.command.label) {
                    if form.command.confirm == nil {
                        Task { await model.approve(form, answers: answers, confirmed: false) }
                    } else {
                        confirming = true
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(busy || !answers.canSubmit(form: form, rowChoices: rowChoices))
                .accessibilityIdentifier("report.form.\(form.command.id)")
            }
        }
        .confirmationDialog(
            form.command.label, isPresented: $confirming, titleVisibility: .visible
        ) {
            Button(form.command.label) {
                Task { await model.approve(form, answers: answers, confirmed: true) }
            }
        } message: {
            Text(form.command.confirm ?? "")
        }
    }
}
