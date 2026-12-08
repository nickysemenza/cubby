/// A Today section's load state; the nutrition views in `CubbyRecords` share it.
package enum TodaySectionState<Value> {
    case loading
    case loaded(Value)
    case failed(String)
}
