import Foundation
import Security
import Synchronization

#if SWIFT_PACKAGE
    import CubbyKitCore
#endif

// Foundation-only on purpose: the iOS widget extension compiles this file directly (project.yml)
// instead of linking CubbyKit, whose Rust FFI, GRDB and manifests do not fit a widget's memory
// budget. The `HouseholdPulse` mapping lives in HouseholdPulseRefresh.swift.

/// The household pulse as the app last read it, kept for the Home Screen widget and the
/// "Out for delivery" Live Activity.
///
/// The widget has no session, so it never calls the server: the app writes this snapshot after
/// each `observability.householdPulse` read, and the widget draws the last one it finds. A
/// quiet-hours 503 or a cold night snapshot (`data == nil`) keeps the previous snapshot, so the
/// Home Screen never shows an error overnight.
nonisolated public struct HouseholdPulseSnapshot: Codable, Hashable, Sendable {
    /// The Home Screen widget's kind, which the app reloads after writing a new snapshot.
    public static let widgetKind = "com.nickysemenza.cubby.household-pulse"

    public enum Tone: String, Codable, Hashable, Sendable {
        case ok
        case warn
        case quiet
    }

    /// Anonymized same-day delivery belonging to another household member.
    /// Carries only opaque identity, first name, carrier, and confirmed delivery clock.
    public struct HouseholdDelivery: Codable, Hashable, Sendable, Identifiable {
        public var id: String
        public var recipientFirstName: String
        public var carrier: String?
        public var deliveredAt: Date?
        public var statusDay: String

        public init(
            id: String, recipientFirstName: String, carrier: String? = nil,
            deliveredAt: Date? = nil, statusDay: String
        ) {
            self.id = id
            self.recipientFirstName = recipientFirstName
            self.carrier = carrier
            self.deliveredAt = deliveredAt
            self.statusDay = statusDay
        }
    }

    /// One arriving shipment from the pulse.
    public struct Delivery: Codable, Hashable, Sendable, Identifiable {
        public var shipmentShortcode: String
        public var purchaseShortcode: String?
        public var vendorName: String
        public var carrier: String?
        public var trackingSuffix: String?
        /// The carrier's expected household day (`yyyy-MM-dd`), when it gave one.
        public var etaDate: String?
        /// Displayable delivery time window for `etaDate` (e.g. "10:45 AM – 2:45 PM"), when known.
        public var etaWindow: String?
        /// Timezone-resolved start of a same-day delivery window, when both bounds are known.
        public var etaWindowStart: Date?
        /// Timezone-resolved end of a same-day delivery window, strictly after `etaWindowStart`.
        public var etaWindowEnd: Date?
        /// Latest non-estimate scan city/location, when reported by the carrier.
        public var latestLocation: String?
        /// Short delay reason extracted from the latest delayed/exception scan, when known.
        public var delayReason: String?
        /// Confirmed delivery timestamp from the winning stated delivered scan, when it carries a clock.
        public var deliveredAt: Date?
        /// Leading item summary from the linked purchase ("Air Filter + 2 more"), when known.
        public var itemSummary: String?
        public var itemCount: Int
        /// Canonical cover URL from the server's display-image policy, when available.
        public var imageURL: String?
        /// True when `imageURL` is a vendor or carrier brand mark rather than a product photo.
        public var imageIsBrandMark: Bool
        /// Carrier Vendor display image URL, used when the shipment has no product cover.
        public var carrierImageURL: String?
        /// Latest non-forecast carrier event kind (`out_for_delivery`, `in_transit`, `label_created`, etc.).
        public var status: String
        /// Household calendar day (`yyyy-MM-dd`) of the latest status observation, when known.
        public var statusDay: String?
        public var delivered: Bool
        /// The carrier has it out for delivery today.
        public var outForDelivery: Bool
        /// The carrier reported a delay; the package is still moving.
        public var delayed: Bool
        /// The earliest current estimate when sources disagree (`yyyy-MM-dd`), else nil.
        public var etaFrom: String?
        /// What this box holds when the Shipment names its items (a split order's share).
        public var itemNames: [String]
        /// Stock-tracked lines in a delivered box not yet received into Inventory.
        public var receivableCount: Int

        public var id: String { shipmentShortcode }

        public init(
            shipmentShortcode: String, purchaseShortcode: String?, vendorName: String,
            carrier: String?, etaDate: String?, etaWindow: String? = nil,
            etaWindowStart: Date? = nil, etaWindowEnd: Date? = nil,
            latestLocation: String? = nil, delayReason: String? = nil,
            deliveredAt: Date? = nil, itemSummary: String? = nil,
            itemCount: Int = 0, imageURL: String? = nil, imageIsBrandMark: Bool = false,
            carrierImageURL: String? = nil, status: String? = nil, statusDay: String? = nil,
            delivered: Bool, outForDelivery: Bool = true, delayed: Bool = false,
            etaFrom: String? = nil, itemNames: [String] = [], receivableCount: Int = 0
        ) {
            self.shipmentShortcode = shipmentShortcode
            self.purchaseShortcode = purchaseShortcode
            self.vendorName = vendorName
            self.carrier = carrier
            self.etaDate = etaDate
            self.etaWindow = etaWindow
            self.etaWindowStart = etaWindowStart
            self.etaWindowEnd = etaWindowEnd
            self.latestLocation = latestLocation
            self.delayReason = delayReason
            self.deliveredAt = deliveredAt
            self.itemSummary = itemSummary
            self.itemCount = itemCount
            self.imageURL = imageURL
            self.imageIsBrandMark = imageIsBrandMark
            self.carrierImageURL = carrierImageURL
            self.status =
                status
                ?? Self.fallbackStatus(delivered: delivered, delayed: delayed, outForDelivery: outForDelivery)
            self.statusDay = statusDay
            self.delivered = delivered
            self.outForDelivery = outForDelivery
            self.delayed = delayed
            self.etaFrom = etaFrom
            self.itemNames = itemNames
            self.receivableCount = receivableCount
        }

        private enum CodingKeys: String, CodingKey {
            case shipmentShortcode, purchaseShortcode, vendorName, carrier, etaDate, etaWindow
            case etaWindowStart, etaWindowEnd, latestLocation, delayReason, deliveredAt
            case itemSummary, itemCount, imageURL, imageIsBrandMark, carrierImageURL, status, statusDay
            case delivered
            case outForDelivery, delayed, etaFrom, itemNames, receivableCount, trackingSuffix
        }

        public init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            shipmentShortcode = try container.decode(String.self, forKey: .shipmentShortcode)
            purchaseShortcode = try container.decodeIfPresent(String.self, forKey: .purchaseShortcode)
            vendorName = try container.decode(String.self, forKey: .vendorName)
            carrier = try container.decodeIfPresent(String.self, forKey: .carrier)
            etaDate = try container.decodeIfPresent(String.self, forKey: .etaDate)
            etaWindow = try container.decodeIfPresent(String.self, forKey: .etaWindow)
            etaWindowStart = try container.decodeIfPresent(Date.self, forKey: .etaWindowStart)
            etaWindowEnd = try container.decodeIfPresent(Date.self, forKey: .etaWindowEnd)
            latestLocation = try container.decodeIfPresent(String.self, forKey: .latestLocation)
            delayReason = try container.decodeIfPresent(String.self, forKey: .delayReason)
            deliveredAt = try container.decodeIfPresent(Date.self, forKey: .deliveredAt)
            itemSummary = try container.decodeIfPresent(String.self, forKey: .itemSummary)
            itemCount = try container.decodeIfPresent(Int.self, forKey: .itemCount) ?? 0
            imageURL = try container.decodeIfPresent(String.self, forKey: .imageURL)
            imageIsBrandMark = try container.decodeIfPresent(Bool.self, forKey: .imageIsBrandMark) ?? false
            carrierImageURL = try container.decodeIfPresent(String.self, forKey: .carrierImageURL)
            delivered = try container.decode(Bool.self, forKey: .delivered)
            // A snapshot stored before these fields held only out-for-delivery packages.
            outForDelivery = try container.decodeIfPresent(Bool.self, forKey: .outForDelivery) ?? true
            delayed = try container.decodeIfPresent(Bool.self, forKey: .delayed) ?? false
            status =
                try container.decodeIfPresent(String.self, forKey: .status)
                ?? Self.fallbackStatus(delivered: delivered, delayed: delayed, outForDelivery: outForDelivery)
            statusDay = try container.decodeIfPresent(String.self, forKey: .statusDay)
            etaFrom = try container.decodeIfPresent(String.self, forKey: .etaFrom)
            trackingSuffix = try container.decodeIfPresent(String.self, forKey: .trackingSuffix)
            itemNames = try container.decodeIfPresent([String].self, forKey: .itemNames) ?? []
            receivableCount = try container.decodeIfPresent(Int.self, forKey: .receivableCount) ?? 0
        }

        private static func fallbackStatus(delivered: Bool, delayed: Bool, outForDelivery: Bool) -> String {
            if delivered { return "delivered" }
            if delayed { return "delayed" }
            return outForDelivery ? "out_for_delivery" : "in_transit"
        }

        /// "In this box: A ×2, B" for a box whose Shipment names more than one item.
        public var boxContentsLine: String? {
            itemNames.count > 1 ? "In this box: \(itemNames.joined(separator: ", "))" : nil
        }

        /// Human-readable primary title: item summary when known, otherwise vendor/shipment name.
        public var displayTitle: String {
            let summary = itemSummary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return summary.isEmpty ? vendorName : summary
        }

        /// Vendor name when the primary title is an item summary distinct from the vendor.
        public var displayVendorContext: String? {
            let summary = itemSummary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !summary.isEmpty else { return nil }
            let vendor = vendorName.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !vendor.isEmpty, vendor.caseInsensitiveCompare(summary) != .orderedSame else {
                return nil
            }
            return vendor
        }

        /// Product cover when available, otherwise carrier logo URL.
        public var resolvedThumbnailURL: String? {
            if let imageURL, !imageURL.isEmpty { return imageURL }
            if let carrierImageURL, !carrierImageURL.isEmpty { return carrierImageURL }
            return nil
        }

        /// True when the resolved thumbnail is a vendor or carrier brand mark rather than a product photo.
        public var thumbnailIsLogo: Bool {
            thumbnailIsCarrierLogo || (imageIsBrandMark && imageURL?.isEmpty == false)
        }

        /// True when the resolved thumbnail is specifically the carrier's own logo, so callers can
        /// omit repeating the carrier name beside it.
        public var thumbnailIsCarrierLogo: Bool {
            guard let carrierImageURL, !carrierImageURL.isEmpty,
                let resolved = resolvedThumbnailURL
            else { return false }
            return resolved == carrierImageURL
        }

        /// Short delivery window for tight subtitles ("10:45 AM – 2:45 PM" → "10:45–2:45").
        public var compactEtaWindow: String? {
            guard let raw = etaWindow?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty
            else { return nil }
            let parts = raw.components(separatedBy: " – ")
            guard parts.count == 2 else { return raw }
            let stripMeridiem = { (token: String) in
                token
                    .replacingOccurrences(of: " AM", with: "")
                    .replacingOccurrences(of: " PM", with: "")
                    .trimmingCharacters(in: .whitespaces)
            }
            let start = stripMeridiem(parts[0])
            let end = stripMeridiem(parts[1])
            return start.isEmpty || end.isEmpty ? raw : "\(start)–\(end)"
        }

        /// Human-readable status label matching web Today's Arriving list.
        public var statusDisplayLabel: String {
            let displayStatus =
                delivered ? "delivered" : delayed ? "delayed" : outForDelivery ? "out_for_delivery" : status
            return SharedConstants.shipmentStatusLabels[displayStatus]
                ?? SharedConstants.unknownShipmentStatusLabel
        }

        /// Normalized carrier badge slug matching the server APNs builder.
        public var carrierCode: String? {
            Self.normalizeCarrierCode(carrier)
        }

        public static func normalizeCarrierCode(_ carrier: String?) -> String? {
            guard let lower = carrier?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                !lower.isEmpty
            else { return nil }
            if lower.contains("ups") { return "ups" }
            if lower.contains("usps") || lower.contains("postal") { return "usps" }
            if lower.contains("fedex") { return "fedex" }
            if lower.contains("amazon") || lower.contains("amzl") { return "amazon" }
            if lower.contains("dhl") { return "dhl" }
            if lower.contains("ontrac") { return "ontrac" }
            if lower.contains("lasership") { return "lasership" }
            if lower.contains("gofo") { return "gofo" }
            if lower.contains("uniuni") { return "uniuni" }
            if lower.contains("veho") { return "veho" }
            if lower.contains("speedx") { return "speedx" }
            return nil
        }

        /// Stable cache key combining shipment identity and current cover URL so cover edits
        /// or removals invalidate cached bytes and force ActivityKit/WidgetKit redraws.
        public var thumbnailKey: String? {
            guard let url = resolvedThumbnailURL else { return nil }
            return Self.thumbnailKey(shipmentShortcode: shipmentShortcode, imageURL: url)
        }

        public static func thumbnailKey(shipmentShortcode: String, imageURL: String) -> String {
            var hash: UInt64 = 14_695_981_039_346_656_037
            for byte in imageURL.utf8 {
                hash ^= UInt64(byte)
                hash &*= 1_099_511_628_211
            }
            return "\(shipmentShortcode)#\(String(hash, radix: 16))"
        }
    }

    /// The server's one-line summary ("Caught up · 2 packages arriving").
    public var caughtUpSentence: String
    public var statusTone: Tone
    public var needsYouCount: Int
    public var arrivingCount: Int
    /// The member's arriving shipments, in server order; `today(on:)` picks and orders today's.
    public var deliveries: [Delivery]
    /// Anonymized same-day deliveries belonging to other household members.
    public var householdDeliveredToday: [HouseholdDelivery]
    public var quietHoursActive: Bool
    public var quietHoursUntil: Date?
    /// When the server computed this pulse (or, without one, when the app read it).
    public var updatedAt: Date

    public init(
        caughtUpSentence: String, statusTone: Tone, needsYouCount: Int, arrivingCount: Int,
        deliveries: [Delivery], householdDeliveredToday: [HouseholdDelivery] = [],
        quietHoursActive: Bool, quietHoursUntil: Date?,
        updatedAt: Date
    ) {
        self.caughtUpSentence = caughtUpSentence
        self.statusTone = statusTone
        self.needsYouCount = needsYouCount
        self.arrivingCount = arrivingCount
        self.deliveries = deliveries
        self.householdDeliveredToday = householdDeliveredToday
        self.quietHoursActive = quietHoursActive
        self.quietHoursUntil = quietHoursUntil
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case caughtUpSentence, statusTone, needsYouCount, arrivingCount, deliveries
        case householdDeliveredToday, quietHoursActive, quietHoursUntil, updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        caughtUpSentence = try container.decode(String.self, forKey: .caughtUpSentence)
        statusTone = try container.decode(Tone.self, forKey: .statusTone)
        needsYouCount = try container.decode(Int.self, forKey: .needsYouCount)
        arrivingCount = try container.decode(Int.self, forKey: .arrivingCount)
        deliveries = try container.decode([Delivery].self, forKey: .deliveries)
        householdDeliveredToday =
            try container.decodeIfPresent([HouseholdDelivery].self, forKey: .householdDeliveredToday) ?? []
        quietHoursActive = try container.decode(Bool.self, forKey: .quietHoursActive)
        quietHoursUntil = try container.decodeIfPresent(Date.self, forKey: .quietHoursUntil)
        updatedAt = try container.decode(Date.self, forKey: .updatedAt)
    }

    /// Quiet hours hold until the server's `quietHoursUntil`; without one, for as long as the
    /// snapshot says so.
    public func isQuiet(at now: Date) -> Bool {
        quietHoursActive && (quietHoursUntil.map { now < $0 } ?? true)
    }

    /// The widget's sentence. During quiet hours it names when updates resume. A quiet snapshot
    /// read after quiet hours ended is stale, and the widget cannot fetch on its own.
    public func headline(at now: Date, timeZone: TimeZone = .current) -> String {
        if isQuiet(at: now) {
            guard let quietHoursUntil else { return "Quiet hours" }
            var style = Date.FormatStyle(date: .omitted, time: .shortened)  // display-format-ok: device zone
            style.timeZone = timeZone
            return "Quiet hours · resumes \(quietHoursUntil.formatted(style))"
        }
        return quietHoursActive ? "Open Cubby to refresh" : caughtUpSentence
    }

    /// When the widget should next re-read the stored snapshot. Re-reading never touches the
    /// network; during quiet hours it waits for the resume time so the sentence flips once.
    public func nextReload(after now: Date) -> Date {
        if isQuiet(at: now), let quietHoursUntil { return quietHoursUntil }
        return now.addingTimeInterval(30 * 60)
    }
}

extension HouseholdPulseSnapshot {
    /// Today's packages, bucketed the way the Live Activity and Home Screen widget list them.
    public struct Today: Equatable, Sendable {
        public var outForDelivery: [Delivery] = []
        public var delayed: [Delivery] = []
        /// Still in transit with an estimate (or estimate window) covering today.
        public var dueToday: [Delivery] = []
        public var deliveredToday: [Delivery] = []
        public var householdDeliveredToday: [HouseholdDelivery] = []

        /// Out for delivery, then delivered today, delayed, and due today.
        public var ordered: [Delivery] { outForDelivery + deliveredToday + delayed + dueToday }
    }

    /// Buckets `deliveries` (one row per shipment) for `day` (`yyyy-MM-dd`).
    public func today(on day: String) -> Today {
        var seen: Set<String> = []
        var today = Today()
        for item in deliveries where seen.insert(item.shipmentShortcode).inserted {
            if item.delivered {
                if item.statusDay == nil || item.statusDay == day { today.deliveredToday.append(item) }
            } else if item.outForDelivery {
                today.outForDelivery.append(item)
            } else if item.delayed {
                today.delayed.append(item)
            } else if Self.isDue(item, on: day) {
                today.dueToday.append(item)
            }
        }
        today.householdDeliveredToday = householdDeliveredToday.filter { $0.statusDay == day }
        return today
    }

    private static func isDue(_ item: Delivery, on day: String) -> Bool {
        guard let etaDate = item.etaDate else { return false }
        if etaDate == day { return true }
        if let etaFrom = item.etaFrom, etaFrom <= day, day <= etaDate { return true }
        return false
    }
}

/// Where the app leaves the latest `HouseholdPulseSnapshot` for the widget extension.
///
/// Backed by a Keychain item in the team-prefixed shared access group named by the
/// `CubbySharedKeychainGroup` Info.plist key, which both the app and the widget extension are
/// entitled to. App Store profiles already allow `<team>.*` Keychain groups, so this needs no new
/// App ID capability or provisioning profile the way an App Group would.
nonisolated public struct HouseholdPulseSnapshotStore: Sendable {
    private let read: @Sendable () -> Data?
    private let write: @Sendable (Data?) -> Void

    public init(read: @escaping @Sendable () -> Data?, write: @escaping @Sendable (Data?) -> Void) {
        self.read = read
        self.write = write
    }

    public func load() -> HouseholdPulseSnapshot? {
        guard let data = read() else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(HouseholdPulseSnapshot.self, from: data)
    }

    /// `nil` removes the snapshot (sign-out).
    public func save(_ snapshot: HouseholdPulseSnapshot?) {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        write(snapshot.flatMap { try? encoder.encode($0) })
    }

    /// The shared Keychain store, or a store that keeps nothing when this bundle declares no
    /// shared group (macOS, host tests).
    public static let shared: HouseholdPulseSnapshotStore = {
        guard
            let group = Bundle.main.object(forInfoDictionaryKey: "CubbySharedKeychainGroup") as? String,
            !group.isEmpty, !group.hasPrefix("$(")
        else { return HouseholdPulseSnapshotStore(read: { nil }, write: { _ in }) }
        return keychain(accessGroup: group)
    }()

    public static func inMemory(_ initial: HouseholdPulseSnapshot? = nil) -> HouseholdPulseSnapshotStore {
        let box = InMemoryBox()
        let store = HouseholdPulseSnapshotStore(
            read: { box.data.withLock { $0 } }, write: { data in box.data.withLock { $0 = data } })
        store.save(initial)
        return store
    }

    static func keychain(accessGroup: String) -> HouseholdPulseSnapshotStore {
        let keychain = PulseKeychainItem(
            service: "com.nickysemenza.cubby.household-pulse", account: "snapshot", accessGroup: accessGroup)
        return HouseholdPulseSnapshotStore(
            read: { keychain.read() }, write: { _ = keychain.write($0) })
    }
}

/// Shared store of small JPEG thumbnails for the active delivery Live Activity and Home Screen
/// widget, keyed by shipment shortcode. Kept in the shared Keychain group beside the pulse
/// snapshot so thumbnails never count against ActivityKit's 4 KB payload budget and require no
/// App Group entitlement.
nonisolated public struct HouseholdPulseThumbnailStore: Sendable {
    private let read: @Sendable () -> Data?
    private let write: @Sendable (Data?) -> Bool

    public init(
        read: @escaping @Sendable () -> Data?,
        write: @escaping @Sendable (Data?) -> Bool
    ) {
        self.read = read
        self.write = write
    }

    public func load() -> [String: Data] {
        guard let data = read() else { return [:] }
        return (try? JSONDecoder().decode([String: Data].self, from: data)) ?? [:]
    }

    /// Empty dictionary removes the Keychain item (sign-out or no active thumbnails).
    /// Returns `true` when the store write succeeded (or cleared cleanly).
    @discardableResult
    public func save(_ thumbnails: [String: Data]) -> Bool {
        guard !thumbnails.isEmpty else {
            return write(nil)
        }
        guard let encoded = try? JSONEncoder().encode(thumbnails) else { return false }
        return write(encoded)
    }

    public static let shared: HouseholdPulseThumbnailStore = {
        guard
            let group = Bundle.main.object(forInfoDictionaryKey: "CubbySharedKeychainGroup") as? String,
            !group.isEmpty, !group.hasPrefix("$(")
        else { return HouseholdPulseThumbnailStore(read: { nil }, write: { _ in false }) }
        return keychain(accessGroup: group)
    }()

    public static func inMemory(_ initial: [String: Data] = [:]) -> HouseholdPulseThumbnailStore {
        let box = InMemoryBox()
        let store = HouseholdPulseThumbnailStore(
            read: { box.data.withLock { $0 } },
            write: { data in
                box.data.withLock { $0 = data }
                return true
            })
        store.save(initial)
        return store
    }

    static func keychain(accessGroup: String) -> HouseholdPulseThumbnailStore {
        let keychain = PulseKeychainItem(
            service: "com.nickysemenza.cubby.delivery-thumbs", account: "thumbnails", accessGroup: accessGroup
        )
        return HouseholdPulseThumbnailStore(
            read: { keychain.read() }, write: { keychain.write($0) })
    }
}

nonisolated private struct PulseKeychainItem: Sendable {
    let service: String
    let account: String
    let accessGroup: String

    func read() -> Data? {
        var lookup = query
        lookup[kSecReturnData as String] = true
        lookup[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(lookup as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    func write(_ data: Data?) -> Bool {
        let base = query
        guard let data else {
            let status = SecItemDelete(base as CFDictionary)
            return status == errSecSuccess || status == errSecItemNotFound
        }
        let update = [kSecValueData as String: data]
        let status = SecItemUpdate(base as CFDictionary, update as CFDictionary)
        if status == errSecSuccess { return true }
        guard status == errSecItemNotFound else { return false }
        var add = base
        add[kSecValueData as String] = data
        // The widget renders after first unlock. Its data never belongs in backups.
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }

    private var query: [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: accessGroup,
        ]
        #if os(macOS)
            query[kSecUseDataProtectionKeychain as String] = true
        #endif
        return query
    }
}

nonisolated private final class InMemoryBox: Sendable {
    let data = Mutex<Data?>(nil)
}
