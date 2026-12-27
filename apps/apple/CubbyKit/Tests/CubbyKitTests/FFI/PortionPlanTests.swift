import CubbyKit
import Testing

struct PortionPlanTests {
    /// The same 600 g, 1,200 kcal batch the Rust and web tests use.
    private func request(_ remaining: [Double?], committed: Double? = 0) -> PortionPlanRequest {
        PortionPlanRequest(
            unit: "g", batch: .init(lower: 600), committed: committed.map { .init(lower: $0) },
            batchCalories: .init(lower: 1_200), remainingCalories: remaining)
    }

    @Test func fittingLeavesFoodThatDividingHandsOut() {
        let pair = request([300, 300])
        #expect(pair.plan(.fitBudgets) == .planned([150, 150], leftover: 300))
        #expect(pair.plan(.divideByBudget) == .planned([300, 300], leftover: 0))
    }

    @Test func threeDinersShareAnExactAmount() {
        let trio = request([900, 900, 900], committed: 500)
        #expect(trio.plan(.fitBudgets) == .planned([33, 33, 33], leftover: 1))
        #expect(trio.plan(.divideByShare([1, 1, 1])) == .planned([33, 34, 33], leftover: 0))
        #expect(
            request([nil, nil]).plan(.divideByShare([60, 40], entered: 100))
                == .planned([60, 40], leftover: 500))
    }

    @Test func missingFactsAndNoHeadroomExplainThemselves() {
        for blocked in [
            request([300, nil]), request([0, -20]), request([300, 300], committed: nil),
            request([300, 300], committed: 650),
        ] {
            guard case .unsupported(let message) = blocked.plan(.fitBudgets) else {
                Issue.record("Expected no plan")
                continue
            }
            #expect(!message.isEmpty)
        }
    }

    @Test func leftoversKeepTheirRangeAndSign() {
        var ranged = request([nil])
        ranged.batch = .init(lower: 500, upper: 700)
        #expect(ranged.leftover(assigned: 200) == .init(lower: 300, upper: 500))
        ranged.committedShare = .init(lower: 0.75)
        #expect(ranged.leftover(assigned: 0) == .init(lower: 125, upper: 175))
        #expect(request([nil]).leftover(assigned: 650) == .init(lower: -50))
        #expect(request([nil], committed: nil).leftover(assigned: 0) == nil)
    }
}
