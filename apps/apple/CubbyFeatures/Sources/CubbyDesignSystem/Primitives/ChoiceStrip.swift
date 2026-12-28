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
                LabeledContent(title) { fittingStrip }
            } else {
                fittingStrip
            }
        #else
            ViewThatFits(in: .horizontal) {
                segmentedPicker
                ScrollView(.horizontal) {
                    compactStrip
                }
                .scrollIndicators(.hidden)
            }
        #endif
    }

    #if os(macOS)
        private var fittingStrip: some View {
            ViewThatFits(in: .horizontal) {
                strip
                ScrollView(.horizontal) {
                    strip
                }
                .scrollIndicators(.hidden)
            }
        }

        private var strip: some View {
            HStack(spacing: CubbyTokens.Space.xs) {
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
                                RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                                    .fill(isOn ? CubbyTokens.surface : Color.clear)
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isOn ? .isSelected : [])
                }
            }
            .padding(CubbyTokens.Space.xs)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                    .fill(CubbyTokens.well)
            )
            .fixedSize()
            .accessibilityElement(children: .contain)
            .accessibilityLabel(title)
        }
    #else
        private var segmentedPicker: some View {
            Picker(title, selection: $selection) {
                ForEach(0..<options.count, id: \.self) { index in
                    Text(options[index].label).tag(options[index].value)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
        }

        private var compactStrip: some View {
            HStack(spacing: CubbyTokens.Space.xs) {
                ForEach(0..<options.count, id: \.self) { index in
                    let option = options[index]
                    let isOn = option.value == selection
                    Button {
                        selection = option.value
                    } label: {
                        Text(option.label)
                            .font(.subheadline.weight(isOn ? .semibold : .regular))
                            .lineLimit(1)
                            .padding(.horizontal, CubbyTokens.Space.md)
                            .frame(minHeight: 32)
                            .foregroundStyle(
                                isOn ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary
                            )
                            .background(
                                Capsule().fill(isOn ? CubbyTokens.surface : Color.clear)
                            )
                            .frame(minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isOn ? .isSelected : [])
                }
            }
            .padding(.horizontal, CubbyTokens.Space.xs)
            .background(Capsule().fill(CubbyTokens.well))
            .accessibilityElement(children: .contain)
            .accessibilityLabel(title)
        }
    #endif
}
