import Charts
import CubbyKitCore
import SwiftUI

package extension View {
    /// Month-and-day labels under a plot of dates; `grid` also rules a hairline at each one.
    func dateXAxis(desiredCount: Int = 4, grid: Bool = true) -> some View {
        chartXAxis {
            AxisMarks(values: .automatic(desiredCount: desiredCount)) { value in
                if grid { AxisGridLine.hairline }
                if let date = value.as(Date.self) {
                    AxisValueLabel { AxisText(DatePresentation.format(date, as: .monthDay)) }
                }
            }
        }
    }

    /// Leading value labels over hairline rules.
    func valueYAxis(_ format: @escaping (Double) -> String) -> some View {
        chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine.hairline
                if let number = value.as(Double.self) {
                    AxisValueLabel { AxisText(format(number)) }
                }
            }
        }
    }
}

private extension AxisGridLine {
    static var hairline: some AxisMark {
        AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5)).foregroundStyle(CubbyTokens.hairline)
    }
}

/// A chart axis's tick text.
package struct AxisText: View {
    let text: String

    package init(_ text: String) { self.text = text }

    package var body: some View {
        Text(text)
            .font(.caption2.monospacedDigit())
            .foregroundStyle(CubbyTokens.graphiteSecondary)
    }
}
