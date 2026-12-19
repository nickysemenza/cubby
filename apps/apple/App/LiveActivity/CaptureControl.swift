import SwiftUI
import WidgetKit

struct CaptureControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "com.nickysemenza.cubby.capture") {
            ControlWidgetButton(action: OpenCaptureControlIntent()) {
                captureControlLabel()
            }
        }
        .displayName("Camera")
        .description("Open Cubby's camera in the mode you last used.")
    }
}
