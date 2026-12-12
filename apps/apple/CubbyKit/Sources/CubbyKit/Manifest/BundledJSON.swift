import Foundation

/// These generated resources are required build inputs. Missing or invalid data is a packaging error.
func bundledJSON<Value: Decodable>(_ name: String) -> Value {
    guard let url = Bundle.module.url(forResource: name, withExtension: "json") else {
        fatalError("\(name).json is missing from the CubbyKit bundle; run `pnpm generate`.")
    }
    do {
        return try JSONDecoder().decode(Value.self, from: Data(contentsOf: url))
    } catch {
        fatalError("\(name).json does not decode: \(error)")
    }
}
