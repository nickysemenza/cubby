/// All HTTP operations, including those without a typed native client method.
public enum OperationCatalog {
    private struct Catalog: Decodable {
        let all: [String]
        let nullInput: Set<String>
        let queries: Set<String>
    }

    private static let catalog: Catalog = bundledJSON("operation-catalog")

    public static let all = catalog.all
    public static let nullInput = catalog.nullInput
    public static let queries = catalog.queries
}
