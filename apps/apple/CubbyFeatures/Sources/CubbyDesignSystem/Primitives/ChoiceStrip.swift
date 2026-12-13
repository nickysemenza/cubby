import SwiftUI

/// A small one-of-N switcher for rows inside a `List` or `Form`. On iOS it is the system
/// segmented picker. On Mac it is a row of plain buttons: an `NSSegmentedControl` hosted in a
/// List or Form row re-measures itself on every row layout, which locked AttributeGraph in a
/// permanent update loop on the Recipe detail. Free-standing toolbars keep the system picker.
package struct ChoiceStrip<Value: Hashable>: View {
    package let title: String
    @Binding package var selection: Value
    package let options: [(value: Value, label: String)]
    /// Shows the title beside the strip on Mac, as a Form row's label; iOS segmented pickers
    /// never draw one.
    package var showsTitle = false

    package init(
        _ title: String, selection: Binding<Value>, options: [(value: Value, label: String)],
        showsTitle: Bool = false
    ) {
        self.title = title
        _selection = selection
        self.options = options
        self.showsTitle = showsTitle
    }

    package var body: some View {
        #if os(macOS)
            if showsTitle {
                LabeledContent(title) { strip }
            } else {
                strip
            }
        #else
            Picker(title, selection: $selection) {
                ForEach(0..<options.count, id: \.self) { index in
                    Text(options[index].label).tag(options[index].value)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
        #endif
    }

    #if os(macOS)
        private var strip: some View {
            HStack(spacing: 2) {
                ForEach(0..<options.count, id: \.self) { index in
                    let option = options[index]
                    let isOn = option.value == selection
                    Button {
                        selection = option.value
                    } label: {
                        Text(option.label)
                            .lineLimit(1)
                            .padding(.horizontal, CubbyTokens.Space.sm)
                            .frame(minHeight: CubbyTokens.controlHeight - 4)
                            .foregroundStyle(
                                isOn ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary
                            )
                            .background(
                                RoundedRectangle(cornerRadius: CubbyTokens.radiusControl, style: .continuous)
                                    .fill(isOn ? CubbyTokens.surface : Color.clear)
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isOn ? .isSelected : [])
                }
            }
            .padding(2)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.radiusControl, style: .continuous)
                    .fill(CubbyTokens.inset)
            )
            .fixedSize()
            .accessibilityElement(children: .contain)
            .accessibilityLabel(title)
        }
    #endif
}
