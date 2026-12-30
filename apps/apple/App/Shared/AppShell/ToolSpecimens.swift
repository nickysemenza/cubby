import CubbyAppCore
import CubbyDesignSystem
import CubbyDesignSystemKitchenSink
import CubbyKit
import SwiftUI

enum ToolSpecimens {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "codeOutcomes", layer: .entityChrome, title: "Barcode lookup outcomes",
            files: ["App/Shared/Search/CodeOutcomeViews.swift"],
            summary: "Choose from matching products, create from a catalog match, or stock an unknown code."
        ) { CodeOutcomesSpecimen(config: $0) },
        .rendered(
            "developerOverlays", layer: .entityChrome, title: "Developer diagnostics",
            files: ["CubbyAppCore/AppShell/DeveloperOverlays.swift"],
            summary: "Timing in text and over media, with a typed payload you can copy."
        ) { DeveloperDiagnosticsSpecimen(config: $0) },
        .rendered(
            "plotDrill", layer: .entityChrome, title: "Plot drill links",
            files: ["CubbyAppCore/AppShell/PlotDrillLink.swift"],
            summary: "A link behind a whole plot range or a locked bucket."
        ) { _ in PlotDrillSpecimen() },
        .rendered(
            "retainedLoad", layer: .entityChrome, title: "Retained refresh failure",
            files: ["CubbyAppCore/AppShell/RetainedLoad.swift"],
            summary: "A failed refresh leaves the previous result on screen and offers a retry."
        ) { _ in RetainedLoadSpecimen() },
    ]
}

private struct CodeOutcomesSpecimen: View {
    let config: KitchenSinkConfig
    @State private var outcome: String?
    @State private var creating = false

    private static let catalog = try! JSONDecoder().decode(
        UpcLookupOutputValue.self,
        from: Data(
            """
            {
              "upc":"00000000000031", "name":"Sample dried peas", "manufacturer":null,
              "brand":"Sample Pantry Co.", "category":null, "description":null,
              "priceDollars":null, "imageUrl":null, "source":"manual", "cached":true
            }
            """.utf8
        )
    )

    var body: some View {
        let products = [
            EntityRow(
                id: "PRD-7M4P",
                title: config.pick(
                    "Loose-leaf tea · tin", "Spring harvest jasmine green tea in a refillable tin"),
                subtitle: "80 g", imageURL: nil,
                raw: ["brand": "Sample Tea Co."]),
            EntityRow(
                id: "PRD-2C6R", title: "Loose-leaf tea · refill",
                subtitle: "160 g", imageURL: nil,
                raw: ["brand": "Sample Tea Co."]),
        ]
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ProductMatchesPanel(rows: products, code: "00000000000024") { row in
                outcome = "Selected \(row.title)"
            }
            UnknownCodePanel(
                code: config.pick("00000000000031", "00000000000048"),
                catalog: config.pick(Self.catalog, nil),
                creating: creating,
                onCreate: { creating = true },
                onStock: { outcome = "Ready to stock at a location" }
            )
            if creating {
                Button("Finish sample creation") {
                    creating = false
                    outcome = "Product created in the specimen"
                }
            }
            if let outcome {
                Text(outcome).font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

private struct DeveloperDiagnosticsSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        let timing = config.pick("photo.rank · 42 ms", "record.resolveReferences · 1,428 ms · fallback")
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            DevOverlayText(timing)
            Image(decorative: KitchenSinkFixtures.samplePhotoOlive, scale: 1)
                .resizable()
                .scaledToFill()
                .frame(width: 210, height: 100)
                .clipped()
                .overlay(alignment: .bottomLeading) {
                    DevOverlayText("Rank 1 · 0.91\nSample cover", overMedia: true)
                        .padding(CubbyTokens.Space.xs)
                }
            CopyDiagnosticsButton {
                PhotoChooserRowDiagnostic(id: "PRD-7M4P", rank: 1, combined: 0.91, lane: "cover")
            }
            .buttonStyle(.bordered)
        }
    }
}

private struct PlotDrillSpecimen: View {
    private static let bucket = try! JSONDecoder().decode(
        PlotBucket.self,
        from: Data(
            """
            {"key":"2027-04","label":"Apr 2027","start":"2027-04-01","end":"2027-04-30","isPartial":false}
            """.utf8
        )
    )
    private static let drill = try! JSONDecoder().decode(
        PlotDrillTarget.self,
        from: Data(
            """
            {"entity":"expense","filters":[],"supportsPivot":false,"dateFilterId":"date"}
            """.utf8
        )
    )

    var body: some View {
        let lane = PlotLane(
            id: "spending", label: "Garden expenses", metric: .expenseSpendingNet, role: .named,
            style: .resolve(role: .named, rank: 0, tone: nil), unit: .currencyCents,
            additive: true, aggregation: .sum,
            points: PlotAdapter.points([Self.bucket], values: [2450], unit: .currencyCents),
            count: 3, countNoun: PlotCountNoun(singular: "expense", plural: "expenses"), drill: Self.drill)
        let frame = PlotFrame(
            dateFrom: "2027-04-01", dateTo: "2027-05-31", buckets: [Self.bucket], lanes: [lane])
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            LabeledContent("April–May") {
                PlotDrillLink(lane: lane, frame: frame, bucket: nil, style: .text)
            }
            LabeledContent("April bucket") {
                PlotDrillLink(lane: lane, frame: frame, bucket: Self.bucket)
            }
        }
        .disabled(true)  // The links describe the synthetic range without opening a live list.
    }
}

private struct RetainedLoadSpecimen: View {
    @State private var load = RetainedLoad<String>(context: "kitchenSink.retainedRefresh")

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if let value = load.value {
                Text(value)
                RetainedLoadFailure(load: load) {
                    await load.refresh {
                        try await Task.sleep(for: .milliseconds(600))
                        return "Potting bench schedule refreshed."
                    }
                }
            }
            if load.failure == nil {
                Button("Simulate a failed refresh") {
                    // A simulated 404 records the expected outcome without sending an error event.
                    let error = CubbyAPIError.decode(
                        status: 404, operationID: "kitchenSink.sampleSchedule",
                        body: Data(#"{"message":"The sample schedule could not be refreshed."}"#.utf8))
                    load.apply(.failure(error))
                }
                .buttonStyle(.bordered)
            }
        }
        .task {
            if load.value == nil { load.apply(.success("Sand the potting bench · Apr 17")) }
        }
    }
}
