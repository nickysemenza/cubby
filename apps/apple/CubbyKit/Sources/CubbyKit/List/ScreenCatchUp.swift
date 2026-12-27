/// How far a screen has caught up with this app's writes and with changed images. A list model kept
/// while its screen is gone keeps this too, so the screen catches up when it returns.
@MainActor
public final class ScreenCatchUp {
    public var writes: (keys: Set<EntityKey>, revision: Int)?
    public var images: Int?
    /// The list behind a search missed a reread, which it owes once the search is cleared.
    public var owesList = false

    public init() {}
}
