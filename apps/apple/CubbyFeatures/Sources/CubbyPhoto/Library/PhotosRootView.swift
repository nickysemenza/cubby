import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// The Photos tab: the whole library in `CubbyPhotoPicker`'s library mode. Selection lives on
/// `PhotoLibraryStore`, so it survives switching tabs.
package struct PhotosRootView: View {
    package init() {}

    package var body: some View {
        CubbyPhotoPicker(mode: .library(limit: SharedConstants.photoRunImageLimit))
    }
}
