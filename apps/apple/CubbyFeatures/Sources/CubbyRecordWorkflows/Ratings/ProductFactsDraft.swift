import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// A Product as typed: blank means unknown.
struct ProductFactsDraft: Equatable {
    var name = ""
    var brand = ""
    var size = ""
    var attributes: [String: String] = [:]

    init() {}

    init(_ product: RatedProduct) {
        name = product.name
        brand = product.brand ?? ""
        size = product.size ?? ""
        attributes = product.attributes
    }

    init(_ read: ProductIdentification) {
        name = read.name
        // The reader's wording for a maker it couldn't see.
        brand = read.manufacturer == "(unspecified)" ? "" : read.manufacturer
        size = read.size ?? ""
        for fact in read.attributes { attributes[fact.key] = fact.value }
    }

    /// Trimmed, with blank attributes left out so they stay unknown.
    var normalized: Self {
        var result = self
        result.name = Self.trim(name)
        result.brand = Self.trim(brand)
        result.size = Self.trim(size)
        result.attributes = attributes.mapValues(Self.trim).filter { !$0.value.isEmpty }
        return result
    }

    var hasName: Bool { !Self.trim(name).isEmpty }

    /// Takes `next` wherever the field is blank or still holds `previous`; a typed value stays.
    mutating func fill(from next: Self, replacing previous: Self) {
        func pick(_ current: String, _ old: String, _ new: String) -> String {
            Self.trim(current).isEmpty || current == old ? new : current
        }
        name = pick(name, previous.name, next.name)
        brand = pick(brand, previous.brand, next.brand)
        size = pick(size, previous.size, next.size)
        for key in Set(previous.attributes.keys).union(next.attributes.keys) {
            attributes[key] = pick(
                attributes[key] ?? "", previous.attributes[key] ?? "", next.attributes[key] ?? "")
        }
    }

    mutating func restoreIdentity(from product: RatedProduct) {
        let original = Self(product)
        (name, brand, size) = (original.name, original.brand, original.size)
    }

    private static func trim(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Form sections for a Product's name, brand, size and the profile's own fields.
struct ProductFactsFields: View {
    let profile: ProductRatingProfile
    @Binding var facts: ProductFactsDraft
    var attributesOnly = false

    var body: some View {
        if !attributesOnly {
            Section(profile.labels.product) {
                field("Name", text: $facts.name, prompt: "Required")
                field(profile.labels.brand, text: $facts.brand)
                field(profile.labels.size, text: $facts.size)
            }
        }
        if !profile.fields.isEmpty {
            Section("Details") {
                ForEach(profile.fields, id: \.key) { item in
                    let value = Binding(
                        get: { facts.attributes[item.key] ?? "" }, set: { facts.attributes[item.key] = $0 })
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        field(item.label, text: value)
                        if let options = item.options, !options.isEmpty {
                            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                                ForEach(options, id: \.self) { option in
                                    CubbyButton(
                                        option, role: value.wrappedValue == option ? .primary : .secondary
                                    ) {
                                        value.wrappedValue = value.wrappedValue == option ? "" : option
                                    }
                                    .accessibilityLabel("\(item.label): \(option)")
                                }
                            }
                        }
                        if let hint = item.hint {
                            Text(hint).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                }
            }
        }
    }

    private func field(_ label: String, text: Binding<String>, prompt: String = "Unknown") -> some View {
        LabeledContent(label) {
            TextField(label, text: text, prompt: Text(prompt))
                .labelsHidden()
                .multilineTextAlignment(.trailing)
                .autocorrectionDisabled()
        }
    }
}
