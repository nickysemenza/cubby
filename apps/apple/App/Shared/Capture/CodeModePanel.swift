import CubbyKit
import SwiftUI

/// Code mode: what one code resolves to, and where to take it next. Reading writes nothing; the
/// result stays in the panel until the member opens it, stocks it or reads another code.
struct CodeModePanel: View {
    @Environment(AppModel.self) private var model
    @Bindable var camera: CameraModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: FieldGuideTokens.Space.md) {
                CodeEntryField(
                    prompt: "Barcode, ISBN, or label", text: $camera.codeEntry, actionTitle: "Look up",
                    submit: camera.submitCodeEntry)
                if camera.resolving {
                    LoadingIndicator(label: "Resolving code").frame(maxWidth: .infinity)
                } else if let outcome = camera.outcome {
                    result(outcome)
                } else if let error = camera.codeError {
                    DiagnosticMessage(message: error)
                        .font(.fieldGuideBody)
                        .foregroundStyle(FieldGuideTokens.destructive)
                } else {
                    note("Reading a code writes nothing.")
                }
            }
            .padding(.horizontal, FieldGuideTokens.Space.lg)
            .padding(.bottom, FieldGuideTokens.Space.lg)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .fieldGuideScreen()
    }

    @ViewBuilder
    private func result(_ outcome: LookupOutcome) -> some View {
        switch outcome {
        case .link(.entity(.location, let id)):
            heading(
                camera.capture.location?.name ?? id, detail: "Location set. Counts and photos apply here.")
            actions {
                Button("Open") { open(.entity(.location, id: id)) }
                Button("Count here") { Task { await camera.openRecount(scope: LocationCode(id)) } }
            }
        case .link(.entity(let key, let id)):
            heading(id, detail: nil, symbol: EntityCatalog[key].sfSymbol)
            actions { Button("Open") { open(.entity(key, id: id)) } }
        case .link(let link):
            heading(link.url.absoluteString, detail: nil, symbol: "link")
            actions { Button("Open") { model.navigator.open(link) } }
        case .products(let rows, let code):
            heading(
                rows.count == 1 ? "1 product carries this code" : "\(rows.count) products carry this code",
                detail: code, symbol: "barcode")
            Panel(padding: 0, spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    if index > 0 { PanelDivider() }
                    Button {
                        open(.entity(.product, id: row.id))
                    } label: {
                        CoverIdentityRow(
                            title: row.title, imageURL: row.imageURL,
                            symbol: EntityCatalog[.product].sfSymbol
                        ) {
                            if let subtitle = row.subtitle, !subtitle.isEmpty {
                                Text(subtitle)
                                    .font(.fieldGuideLabel)
                                    .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                                    .lineLimit(1)
                            }
                        } trailing: {
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                        }
                        .padding(.horizontal, FieldGuideTokens.Space.md)
                    }
                    .buttonStyle(.plain)
                }
            }
            actions {
                Button("Stock here…") { camera.stockHere(code: code) }
                Button("Count here") {
                    Task { await camera.openRecount(scope: camera.capture.location?.id) }
                }
            }
            note(
                "Stock here opens the sweep with this code ready to submit. Nothing is added until you submit it."
            )
        case .unknownCode(let code, let catalog):
            UnknownCodePanel(code: code, catalog: catalog, creating: camera.creatingProduct) {
                Task {
                    if let id = await camera.createProduct(code: code) { open(.entity(.product, id: id)) }
                }
            } onStock: {
                camera.stockHere(code: code)
            }
        case .text(let value):
            heading("“\(value)” is not a code", detail: nil, symbol: "magnifyingglass")
            actions {
                Button("Search for it") {
                    model.navigator.pendingSearchQuery = value
                    model.navigator.open(.search)
                }
            }
        }
    }

    private func open(_ link: CubbyLink) {
        if case .entity(_, let id) = link { RecentEntities.record(id) }
        camera.clearOutcome()
        model.navigator.openInPlace(link)
    }

    private func heading(
        _ title: String, detail: String?, symbol: String = EntityCatalog[.location].sfSymbol
    ) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: FieldGuideTokens.Space.sm) {
            Image(systemName: symbol).foregroundStyle(FieldGuideTokens.graphiteSecondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.fieldGuideTitle)
                    .foregroundStyle(FieldGuideTokens.graphite)
                    .textSelection(.enabled)
                if let detail {
                    Text(detail)
                        .font(.fieldGuideLabel)
                        .foregroundStyle(FieldGuideTokens.graphiteSecondary)
                        .textSelection(.enabled)
                }
            }
            Spacer(minLength: FieldGuideTokens.Space.sm)
            Button("Clear", systemImage: "xmark.circle.fill", action: camera.clearOutcome)
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
                .foregroundStyle(FieldGuideTokens.graphiteSecondary)
        }
    }

    private func actions(@ViewBuilder _ buttons: () -> some View) -> some View {
        HStack(spacing: FieldGuideTokens.Space.sm) { buttons() }
            .buttonStyle(.bordered)
            .tint(FieldGuideTokens.interaction)
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(.fieldGuideLabel)
            .foregroundStyle(FieldGuideTokens.graphiteSecondary)
            .fixedSize(horizontal: false, vertical: true)
    }
}

#Preview {
    @Previewable @State var appModel = PreviewFixtures.signedInModel()
    CodeModePanel(
        camera: CameraModel(
            client: appModel.client, featurePrints: appModel.featurePrints, host: "preview",
            credentialKey: "preview")
    )
    .environment(appModel)
}
