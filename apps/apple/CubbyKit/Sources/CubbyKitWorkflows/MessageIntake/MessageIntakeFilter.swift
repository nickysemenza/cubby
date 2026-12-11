import CubbyKitCore
import Foundation

/// Decides on the phone whether a received text may leave it. Verification codes never do, and
/// the deny-list is compiled in so a server rule cannot relax it. Everything else must match a
/// positive cue, and a text from a person (not a shortcode or business agent) must also carry a
/// structured cue such as a carrier tracking number, so a friend's "your package came" stays put.
public nonisolated struct MessageIntakeFilter: Sendable {
    /// The cues the server manages (`imports.messageIntakeRules`), cached between launches.
    public struct Rules: Codable, Sendable, Equatable {
        public struct Cue: Codable, Sendable, Equatable {
            public var domain: String
            public var label: String
            /// Case-insensitive, in the ICU/ECMAScript subset both sides compile.
            public var pattern: String

            public init(domain: String, label: String, pattern: String) {
                self.domain = domain
                self.label = label
                self.pattern = pattern
            }
        }

        public var version: Int
        public var cues: [Cue]
        public var automatedSenderMaxLength: Int

        public init(version: Int, cues: [Cue], automatedSenderMaxLength: Int) {
            self.version = version
            self.cues = cues
            self.automatedSenderMaxLength = automatedSenderMaxLength
        }

        /// Shipped with the app, so the first text after install works before any refresh.
        /// Version 0 so any server copy replaces it.
        public static let defaults = Rules(
            version: 0,
            cues: [
                Cue(domain: "receipt", label: "Toast receipt", pattern: #"toasttab\.com/receipts/"#),
                Cue(
                    domain: "shipment", label: "Carrier",
                    pattern:
                        #"\b(?:UPS|FedEx|USPS|OnTrac|LaserShip|GOFO|Cirro|UniUni|SpeedX|DHL|Veho|Amazon)\b"#
                ),
                Cue(
                    domain: "shipment", label: "Retailer delivery",
                    pattern: #"\b(?:Home Depot|Walmart|Target|Costco|Best Buy|Lowe's|Lowes)\b"#),
                Cue(
                    domain: "shipment", label: "Delivery status",
                    pattern:
                        #"\b(?:delivered|out for delivery|arriving|in transit|shipped|tracking|package|parcel|delivery)\b"#
                ),
            ],
            automatedSenderMaxLength: 8)
    }

    public enum DropReason: String, Sendable, Equatable {
        case empty
        case verificationCode
        case noCue
        case personalSender
    }

    public enum Decision: Sendable, Equatable {
        /// Send it; `domain` is the first matching cue's, receipt before shipment.
        case forward(domain: String)
        case drop(DropReason)
    }

    /// Phrases naming a code the household uses at a locker or door. Removed before the
    /// verification test, so "Your pickup code is 4821" still forwards.
    static let deliveryCodePatterns = [
        #"\b(?:locker|pickup|pick-up|pick up|access|gate|door|delivery|parcel|package|lobby|building)\s+(?:code|pin)\b"#
    ]

    /// Authentication wording. Mirrors the server's list and is not configurable.
    static let verificationPatterns = [
        #"\b(?:verification|verify|authentication|auth|security|login|log-in|log in|sign-in|sign in|signin|confirmation|activation|validation|one-time|one time|2-step|two-step|two-factor)\s+(?:code|pin|passcode|number)\b"#,
        #"\bone[- ]?time\s+pass(?:word|code)\b"#,
        #"\b(?:passcode|otp|2fa|mfa|safekey)\b"#,
        #"\bG-\d{4,8}\b"#,
        #"\b(?:your|the)\s+code\s+(?:is|:)"#,
        #"\b(?:do not|don't|dont|never)\s+share\s+(?:this|the|your|it)\b"#,
    ]

    /// Cues specific enough to forward a text from a person's number: a carrier's tracking
    /// number, a Toast receipt link, or a carrier's own "UPS:" style prefix.
    static let structuredPatterns = [
        #"\b1Z[0-9A-Z]{16}\b"#,
        #"\b9[1-5]\d{18,20}\b"#,
        #"\bFedEx\b[^\n]{0,80}?\b(?:\d{12}|\d{15}|\d{20})\b"#,
        #"https://(?:www\.)?toasttab\.com/receipts/[A-Za-z0-9_-]+"#,
        #"^\s*(?:UPS|FedEx)\s*:"#,
        #"^\s*USPS\b"#,
    ]

    private static let deliveryCodes = compile(deliveryCodePatterns)
    private static let verification = compile(verificationPatterns)
    private static let structured = compile(structuredPatterns)

    public let rules: Rules
    private let cues: [(domain: String, regex: NSRegularExpression)]

    public init(rules: Rules = .defaults) {
        self.rules = rules
        // A cue the phone cannot compile is skipped, never fatal.
        cues = rules.cues.compactMap { cue in
            (try? NSRegularExpression(pattern: cue.pattern, options: [.caseInsensitive]))
                .map { (cue.domain, $0) }
        }
    }

    public func evaluate(sender: String, content: String) -> Decision {
        guard !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .drop(.empty)
        }
        if Self.isVerificationCode(content) { return .drop(.verificationCode) }
        guard let domain = domain(of: content) else { return .drop(.noCue) }
        if isAutomatedSender(sender) || Self.matches(Self.structured, content) {
            return .forward(domain: domain)
        }
        return .drop(.personalSender)
    }

    /// True for an authentication or verification text; delivery codes do not count.
    public static func isVerificationCode(_ content: String) -> Bool {
        var text = content
        for pattern in deliveryCodes {
            text = pattern.stringByReplacingMatches(
                in: text, range: NSRange(text.startIndex..., in: text), withTemplate: " ")
        }
        return matches(verification, text)
    }

    /// Numeric shortcodes (3–8 digits), Google RBM agents and business URNs. A contact name
    /// (even a short one like "Mom") or a full phone number is a person.
    public func isAutomatedSender(_ sender: String) -> Bool {
        let trimmed = sender.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if lower.hasSuffix("@rbm.goog") || lower.hasPrefix("urn:biz:") { return true }
        return trimmed.count >= 3 && trimmed.count <= rules.automatedSenderMaxLength
            && trimmed.allSatisfy { $0.isASCII && $0.isNumber }
    }

    private func domain(of content: String) -> String? {
        let hits = Set(cues.filter { Self.matches([$0.regex], content) }.map(\.domain))
        if hits.contains("receipt") { return "receipt" }
        if hits.contains("shipment") { return "shipment" }
        return hits.sorted().first
    }

    private static func compile(_ patterns: [String]) -> [NSRegularExpression] {
        patterns.map { pattern in
            // Compiled-in literals: a failure is a programming error caught by the tests.
            try! NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .anchorsMatchLines])
        }
    }

    private static func matches(_ patterns: [NSRegularExpression], _ text: String) -> Bool {
        let range = NSRange(text.startIndex..., in: text)
        return patterns.contains { $0.firstMatch(in: text, range: range) != nil }
    }
}
