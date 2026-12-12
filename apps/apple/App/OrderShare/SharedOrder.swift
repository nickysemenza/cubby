import Foundation
import Security

/// One reviewed order at a time. Never persist the source document, web page, or session.
struct SharedOrder: Codable, Identifiable {
    struct Line: Codable {
        let title: String
        let quantity: Int
        let amount: Decimal?
        var productUrl: String?
        var imageUrl: String?
        var seller: String?

        func encode(to encoder: any Encoder) throws {
            var box = encoder.container(keyedBy: CodingKeys.self)
            try box.encode(title, forKey: .title)
            try box.encode(quantity, forKey: .quantity)
            try box.encode(amount, forKey: .amount)
            try box.encodeIfPresent(productUrl, forKey: .productUrl)
            try box.encodeIfPresent(imageUrl, forKey: .imageUrl)
            try box.encodeIfPresent(seller, forKey: .seller)
        }
    }
    struct Charge: Codable {
        let kind: String
        let label: String
        let amount: Decimal
    }
    struct Order: Codable {
        let retailer: String
        let orderId: String
        let pageUrl: String
        let orderedAt: String?
        let currency: String
        let grandTotal: Decimal?
        let lines: [Line]
        let charges: [Charge]
        let extractorVersion: String

        func encode(to encoder: any Encoder) throws {
            var box = encoder.container(keyedBy: CodingKeys.self)
            try box.encode(retailer, forKey: .retailer)
            try box.encode(orderId, forKey: .orderId)
            try box.encode(pageUrl, forKey: .pageUrl)
            try box.encode(orderedAt, forKey: .orderedAt)
            try box.encode(currency, forKey: .currency)
            try box.encode(grandTotal, forKey: .grandTotal)
            try box.encode(lines, forKey: .lines)
            try box.encode(charges, forKey: .charges)
            try box.encode(extractorVersion, forKey: .extractorVersion)
        }
    }
    let id: UUID
    let created: Date
    let order: Order

    enum Failure: Error { case invalid, occupied, unavailable }

    private static func query() throws -> [String: Any] {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "CubbySharedKeychainGroup") as? String,
            !group.isEmpty
        else { throw Failure.unavailable }
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.nickysemenza.cubby.order-share",
            kSecAttrAccount as String: "pending",
            kSecAttrAccessGroup as String: group,
        ]
    }

    static func pending() throws -> SharedOrder? {
        var query = try query()
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure.unavailable }
        let draft = try JSONDecoder().decode(Self.self, from: data)
        guard Date().timeIntervalSince(draft.created) < 86400 else {
            try draft.remove()
            return nil
        }
        return draft
    }

    func save() throws {
        guard try Self.pending() == nil else { throw Failure.occupied }
        let data = try JSONEncoder().encode(self)
        guard data.count < 127 * 1024 else { throw Failure.invalid }
        var query = try Self.query()
        query[kSecAttrGeneric as String] = Data(id.uuidString.utf8)
        query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        query[kSecValueData as String] = data
        guard SecItemAdd(query as CFDictionary, nil) == errSecSuccess else { throw Failure.unavailable }
    }

    func remove() throws {
        var query = try Self.query()
        query[kSecAttrGeneric as String] = Data(id.uuidString.utf8)
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.unavailable }
    }
}
