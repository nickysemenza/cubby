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
    @State private var showAll = false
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
                    Text(
                        "Cubby saves all history and updates you allow to your household archive, including sensitive records. Apple Health access is read-only."
                    )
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
            showAll = false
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
        let known = Set(status.types).union(coverage.keys)
        let query = filter.trimmingCharacters(in: .whitespacesAndNewlines)
        let empty = known.filter { (coverage[$0]?.count ?? 0) == 0 }
        let types = known.filter {
            query.isEmpty
                ? (showAll || !empty.contains($0))
                : measurementTitle($0).localizedCaseInsensitiveContains(query)
        }.sorted {
            let lhs = coverage[$0]?.count ?? 0
            let rhs = coverage[$1]?.count ?? 0
            return lhs == rhs ? measurementTitle($0) < measurementTitle($1) : lhs > rhs
        }
        Section("Measurements") {
            if query.isEmpty && !empty.isEmpty {
                if !showAll
                    && status.checks.contains(where: {
                        empty.contains($0.type)
                            && ($0.state == .failed || $0.state == .unavailable
                                || $0.state == .waitingForUnlock)
                    })
                {
                    Text("Some measurements couldn’t sync. Show all to review them.").foregroundStyle(
                        .secondary)
                }
                Button(showAll ? "Hide empty measurements" : "Show all measurements") { showAll.toggle() }
            }
            if types.isEmpty {
                Text(query.isEmpty ? "No measurements synced yet." : "No matching measurements.")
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
                            Text(
                                type == "HKDocumentTypeIdentifierCDA"
                                    ? "Requires document selection on iPhone" : "Waiting for first sync"
                            ).font(.caption).foregroundStyle(.secondary)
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
    #if os(iOS)
        if let descriptor = HealthKitCatalog.descriptor(for: identifier) { return descriptor.displayName }
    #endif
    let suffix = identifier.components(separatedBy: "TypeIdentifier").last ?? identifier
    return (suffix.isEmpty ? identifier : suffix).replacingOccurrences(
        of: "^HK", with: "", options: .regularExpression
    )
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
            ForEach(samples, id: \.uuid) { sample in
                NavigationLink {
                    HealthReadingDetail(type: type, sample: sample)
                } label: {
                    VStack(alignment: .leading) {
                        if case .value(let label?) = sample.label { Text(label) }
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
    let type: String
    let sample: HealthPageSamplesItem

    var body: some View {
        List {
            Section("Measurement") {
                if case .value(let label?) = sample.label { Text(label).font(.headline) }
                if let value = sample.value {
                    Text("\(value.formatted()) \(sample.unit ?? "")").monospacedDigit()
                }
                LabeledContent("Start") { Text(DatePresentation.absolute(sample.start)) }
                LabeledContent("End") { Text(DatePresentation.absolute(sample.end)) }
            }
            Section("Source") { Text(sample.source) }
        }
        .navigationTitle(measurementTitle(type))
    }
}
