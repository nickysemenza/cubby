import CubbyKit
import Foundation
import Testing

@testable import CubbyRecordLists

@MainActor
struct BulkPreviewCancellationTests {
    @Test func cancelledTaskCannotReplaceTheCurrentPreview() async throws {
        let descriptor = EntityCatalog[.expense]
        let field = try #require(descriptor.field("spendingCategoryId"))
        #expect(EntityBulkEditPreview.supports(field, of: descriptor))
        let client = CubbyClient(
            baseURL: URL(string: "https://example.invalid")!,
            credentials: CredentialProvider(host: "example.invalid", store: InMemorySessionTokenStore()))
        let preview = EntityBulkEditPreview()
        await preview.load(field, ids: [], of: descriptor, client: client)

        await Task {
            withUnsafeCurrentTask { $0?.cancel() }
            await preview.load(nil, ids: [], of: descriptor, client: client)
        }.value

        #expect(preview.fieldKey == field.key)
        #expect(!preview.isLoading)
    }
}
