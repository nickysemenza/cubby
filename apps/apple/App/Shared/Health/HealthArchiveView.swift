import Charts
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Values stay local to this screen and are discarded on account changes.
struct HealthArchiveView: View {
    @Environment(AppModel.self) private var model
    @State private var status: HealthStatus?
    @State private var member: String?
    @State private var filter = ""
    @State private var failed = false
    @State private var confirmErase = false
    @State private var confirmDisconnect = false
    @State private var busy = false

    var body: some View {
        List {
            if failed {
                Button("Couldn’t load Health. Try again") { Task { await refresh() } }
            }
            if let status {
                Section {
                    Picker("Member", selection: Binding(get: { status.member }, set: { member = $0 })) {
                        ForEach(status.members, id: \.id) { item in
                            Text(item.name).tag(item.id)
                        }
                    }
                    .pickerStyle(.segmented)
                    LabeledContent("Apple Health", value: status.connected ? "Connected" : "Disconnected")
                    if status.owner {
                        #if os(iOS)
                            HealthConnectionControls(status: status, refresh: refresh)
                        #else
                            Text("Manage read access in Cubby on your iPhone.").foregroundStyle(.secondary)
                        #endif
                    }
                } footer: {
                    Text("Cubby reads measurements from Apple Health. Nothing is written back.")
                }
                measurements(status)
                if status.owner && (status.connected || !status.coverage.isEmpty) {
                    Section {
                        if status.connected {
                            Button("Disconnect iPhone") { confirmDisconnect = true }
                        }
                        Button("Erase my Health archive", role: .destructive) { confirmErase = true }
                    } footer: {
                        Text(
                            "Disconnecting stops updates and revokes client access. Saved history remains shared until you erase it."
                        )
                    }
                    .disabled(busy)
                }
            } else if !failed {
                ProgressView("Loading Health")
            }
        }
        .navigationTitle("Health")
        .searchable(text: $filter, prompt: "Find a measurement")
        .task(id: member) {
            status = nil
            filter = ""
            await refresh()
        }
        .refreshable { await refresh() }
        .confirmationDialog("Disconnect and keep saved history?", isPresented: $confirmDisconnect) {
            Button("Disconnect") { Task { await disconnect(erase: false) } }
        }
        .confirmationDialog(
            "Permanently erase your imported Health measurements and stop syncing?",
            isPresented: $confirmErase, titleVisibility: .visible
        ) {
            Button("Erase my archive", role: .destructive) { Task { await disconnect(erase: true) } }
        } message: {
            Text("Your original records in Apple Health are unchanged.")
        }
    }

    @ViewBuilder private func measurements(_ status: HealthStatus) -> some View {
        let coverage = Dictionary(uniqueKeysWithValues: status.coverage.map { ($0.type, $0) })
        let types = Set(status.types).union(coverage.keys).filter {
            filter.isEmpty || measurementTitle($0).localizedCaseInsensitiveContains(filter)
        }.sorted {
            let lhs = coverage[$0]?.count ?? 0
            let rhs = coverage[$1]?.count ?? 0
            return lhs == rhs ? $0 < $1 : lhs > rhs
        }
        Section("Measurements") {
            if types.isEmpty {
                Text(filter.isEmpty ? "No measurements shared yet." : "No matching measurements.")
                    .foregroundStyle(.secondary)
            }
            ForEach(types, id: \.self) { type in
                NavigationLink {
                    MeasurementHistory(type: type, member: status.member)
                } label: {
                    VStack(alignment: .leading) {
                        LabeledContent(measurementTitle(type)) {
                            if let row = coverage[type] { Text(row.count, format: .number).monospacedDigit() }
                        }
                        let check = status.checks.first { $0.type == type }
                        if let limit = check?.earliestAuthorized {
                            Text("Access from \(limit, style: .date)").font(.caption).foregroundStyle(
                                .secondary)
                        }
                        if check?.state == .failed || check?.state == .unavailable {
                            Text("Sync unavailable").font(.caption).foregroundStyle(.secondary)
                        }
                        if let row = coverage[type] {
                            let checked = max(check?.checkedAt ?? row.checkedAt, row.checkedAt)
                            let stale = Date.now.timeIntervalSince(checked) > 86400
                            let active = status.connected && status.types.contains(type)
                            let label =
                                !active
                                ? "Saved"
                                : !row.complete ? "Backfill incomplete" : stale ? "Possibly stale" : "Checked"
                            Text("\(label) · \(checked, style: .relative) ago")
                                .font(.caption).foregroundStyle(.secondary)
                            if row.count == 0 {
                                Text("No samples returned").font(.caption).foregroundStyle(.secondary)
                            }
                        } else {
                            Text("Waiting for first sync").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
    }

    private func refresh() async {
        let requested = member
        failed = false
        do {
            let result = try await model.client.healthStatus(.init(member: requested))
            guard member == requested, !Task.isCancelled else { return }
            status = result
        } catch {
            if !Task.isCancelled, member == requested { failed = true }
        }
    }

    private func disconnect(erase: Bool) async {
        guard status?.owner == true, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            _ = try await model.client.disconnectHealth(.init(erase: erase))
            #if os(iOS)
                await HealthSyncCoordinator.shared.stop()
            #endif
            await refresh()
        } catch { failed = true }
    }
}

private func measurementTitle(_ identifier: String) -> String {
    let suffix = identifier.components(separatedBy: "TypeIdentifier").last ?? identifier
    return suffix.replacingOccurrences(of: "^HK", with: "", options: .regularExpression)
        .replacingOccurrences(of: "([a-z])([A-Z])", with: "$1 $2", options: .regularExpression)
}

private struct MeasurementHistory: View {
    @Environment(AppModel.self) private var model
    let type: String
    let member: String
    @State private var samples: [HealthPageSamplesItem] = []
    @State private var more = true
    @State private var cursor: String?
    @State private var loading = false
    @State private var failed = false

    var body: some View {
        List {
            let points = samples.reversed().filter { $0.value != nil }
            if !type.localizedCaseInsensitiveContains("electrocardiogram"), points.count > 1,
                Set(points.map(\.unit)).count == 1
            {
                Section(points.first?.unit ?? "History") {
                    Chart(points, id: \.uuid) { sample in
                        if let value = sample.value {
                            PointMark(x: .value("Time", sample.start), y: .value("Reading", value))
                        }
                    }
                    .chartYScale(domain: .automatic(includesZero: false))
                    .frame(height: 172)
                }
            }
            ForEach(samples, id: \.uuid) { sample in
                NavigationLink {
                    HealthReadingDetail(member: member, type: type, sample: sample)
                } label: {
                    VStack(alignment: .leading) {
                        if let value = sample.value {
                            Text("\(value.formatted()) \(sample.unit ?? "")").monospacedDigit()
                        }
                        Text(DatePresentation.absolute(sample.start))
                        Text(sample.source).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            if loading {
                ProgressView("Loading measurements")
            } else if more {
                Button(failed ? "Couldn’t load measurements. Retry" : "Load older") { Task { await load() } }
            } else if samples.isEmpty {
                Text("No samples returned.").foregroundStyle(.secondary)
            }
        }
        .navigationTitle(measurementTitle(type))
        .task { if samples.isEmpty { await load() } }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let page = try await model.client.browseHealth(.init(member: member, type: type, cursor: cursor))
            samples.append(contentsOf: page.samples)
            cursor = page.nextCursor
            more = cursor != nil
            failed = false
        } catch { failed = true }
    }
}

private struct HealthReadingDetail: View {
    @Environment(AppModel.self) private var model
    let member: String
    let type: String
    let sample: HealthPageSamplesItem
    @State private var index = 0
    @State private var data: String?
    @State private var reading: Reading?
    @State private var fullSeries = false
    @State private var failed = false

    var body: some View {
        List {
            Section("Source") {
                Text(sample.source)
                LabeledContent("Start") { Text(DatePresentation.absolute(sample.start)) }
                LabeledContent("End") { Text(DatePresentation.absolute(sample.end)) }
            }
            if let reading { ReadingPreview(reading: reading) }
            Section("Sample details") {
                if sample.parts > 1 && sample.parts <= 96 {
                    Toggle("Load full series", isOn: $fullSeries)
                }
                if sample.parts > 1 && !fullSeries {
                    Stepper("Part \(index + 1) of \(sample.parts)", value: $index, in: 0...(sample.parts - 1))
                }
                if let data {
                    DisclosureGroup("Source details") {
                        Text(String(data.prefix(12000))).font(.caption.monospaced()).textSelection(.enabled)
                        if data.count > 12000 {
                            Text("Showing the first 12,000 characters.")
                            NavigationLink("View full text") {
                                ScrollView { Text(data).font(.caption.monospaced()).textSelection(.enabled) }
                            }
                        }
                    }
                } else if failed {
                    Text("Details unavailable.")
                } else {
                    ProgressView("Loading details")
                }
            }
        }
        .navigationTitle(measurementTitle(type))
        .task(id: fullSeries ? -1 : index) {
            data = nil
            reading = nil
            failed = false
            do {
                let client = model.client
                var joined = ""
                for part in (fullSeries ? 0..<sample.parts : index..<(index + 1)) {
                    try Task.checkCancellation()
                    let result = try await client.healthDetail(
                        .init(member: member, type: type, uuid: sample.uuid, index: part))
                    joined += result.data
                }
                let parsed = await Reading.decode(joined)
                if !Task.isCancelled { data = joined; reading = parsed }
            } catch { if !Task.isCancelled { failed = true } }
        }
    }
}

private nonisolated struct Reading: Decodable, Sendable {
    struct Point: Decodable, Sendable { let lat, lon: Double }
    let displayName, classification, categoryLabel: String?
    let labels: [String]?
    let locations: [Point]?

    @concurrent static func decode(_ data: String) async -> Reading? {
        try? JSONDecoder().decode(Reading.self, from: Data(data.utf8))
    }
}

private struct ReadingPreview: View {
    let reading: Reading
    var body: some View {
        if let name = reading.displayName ?? reading.categoryLabel ?? reading.classification {
            Text(name).font(.headline)
        }
        if let labels = reading.labels, !labels.isEmpty { Text(labels.joined(separator: ", ")) }
        if let points = reading.locations, let first = points.first {
            Section("Workout route") {
                Canvas { context, size in
                    let correction = cos(first.lat * .pi / 180)
                    let coordinates = points.map { CGPoint(x: $0.lon * correction, y: -$0.lat) }
                    let bounds = coordinates.reduce(CGRect.null) { $0.union(CGRect(origin: $1, size: .zero)) }
                    let scale = min(
                        (size.width - 8) / max(0.000001, bounds.width),
                        (size.height - 8) / max(0.000001, bounds.height))
                    var path = Path()
                    path.addLines(
                        coordinates.map {
                            CGPoint(
                                x: ($0.x - bounds.midX) * scale + size.width / 2,
                                y: ($0.y - bounds.midY) * scale + size.height / 2)
                        })
                    context.stroke(path, with: .color(.accentColor), lineWidth: 2)
                }
                .frame(height: 200)
                .accessibilityLabel("Workout route with \(points.count) recorded points")
            }
        }
    }
}
