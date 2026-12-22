public extension Collection where Element: Sendable {
    /// Runs `transform` over every element with at most `limit` in flight and returns the results
    /// in the collection's order. The first error cancels the rest. A cancelled caller starts
    /// nothing more and gets only what already ran, so it checks cancellation before trusting the
    /// list. `onResult` runs in the caller's isolation as each element finishes.
    func concurrentMap<Output: Sendable, Failure: Error>(
        limit: Int, isolation: isolated (any Actor)? = #isolation,
        onResult: (Output) async -> Void = { _ in },
        _ transform: @escaping @Sendable (Element) async throws(Failure) -> Output
    ) async throws(Failure) -> [Output] {
        let result: Result<[Output], Failure> = await withTaskGroup(
            of: (Int, Result<Output, Failure>).self
        ) { group in
            var pending = enumerated().makeIterator()
            func start() {
                guard !Task.isCancelled, let (index, element) = pending.next() else { return }
                group.addTask {
                    do throws(Failure) { return (index, .success(try await transform(element))) } catch {
                        return (index, .failure(error))
                    }
                }
            }
            for _ in 0..<Swift.max(1, limit) { start() }
            var finished: [(Int, Output)] = []
            for await (index, result) in group {
                switch result {
                case .success(let output):
                    finished.append((index, output))
                    await onResult(output)
                    start()
                case .failure(let error):
                    group.cancelAll()
                    return .failure(error)
                }
            }
            return .success(finished.sorted { $0.0 < $1.0 }.map(\.1))
        }
        return try result.get()
    }
}
