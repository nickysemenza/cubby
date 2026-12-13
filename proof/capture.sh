set -eux
export CUBBY_GENERATE_DONE=1
platform=$1
destination='platform=macOS,arch=arm64'
if [ "$platform" = iOS ];then
  destination='generic/platform=iOS Simulator'
  runtime=$(xcrun simctl list runtimes -j | python3 -c 'import json,sys;print([r["identifier"] for r in json.load(sys.stdin)["runtimes"] if r["isAvailable"] and "iOS-27" in r["identifier"]][-1])')
  phone=$(xcrun simctl list devicetypes -j | python3 -c 'import json,sys;print([r["identifier"] for r in json.load(sys.stdin)["devicetypes"] if r["name"]=="iPhone 17"][0])')
  device=$(xcrun simctl create OrchardFixture "$phone" "$runtime")
  trap 'xcrun simctl shutdown "$device" || true; xcrun simctl delete "$device"' EXIT
fi
sed -i '' '/^@main$/d' apps/apple/App/Shared/AppShell/CubbyApp.swift
cp proof/App.fixture apps/apple/App/Shared/OrchardProof.swift
for side in before after; do
  revision=f0386f53cf951f9a102f5ec49b481e4d6b2fb650
  if [ "$side" = after ]; then revision=HEAD; fi
  git restore --source="$revision" --staged --worktree -- apps/apple/CubbyFeatures/Sources
  cat proof/Calendar.fixture >> apps/apple/CubbyFeatures/Sources/CubbyCalendar/CalendarScreen.swift
  echo "package func taskExample() -> some View { KitchenSinkTaskPreview(config: KitchenSinkConfig()) }" >> apps/apple/CubbyFeatures/Sources/CubbyDesignSystemKitchenSink/KitchenSinkTaskPreview.swift
  xcodegen generate --spec apps/apple/project.yml
  export SHOTS="$PWD/proof/out/$side"
  mkdir -p "$SHOTS"
  xcodebuild -quiet -project apps/apple/Cubby.xcodeproj -scheme "Cubby-$platform" -configuration Debug -destination "$destination" -derivedDataPath apps/apple/DerivedData -clonedSourcePackagesDirPath apps/apple/SourcePackages -skipMacroValidation -onlyUsePackageVersionsFromResolvedFile CODE_SIGNING_ALLOWED=NO ARCHS=arm64 ONLY_ACTIVE_ARCH=YES GCC_GENERATE_DEBUGGING_SYMBOLS=NO build
  if [ "$platform" = macOS ];then
    "apps/apple/DerivedData/Build/Products/Debug/Cubby Dev.app/Contents/MacOS/Cubby Dev"
  else
    app=$(find apps/apple/DerivedData/Build/Products/Debug-iphonesimulator -maxdepth 1 -name '*.app' | head -1)
    bundle=$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Info.plist")
    xcrun simctl boot "$device"
    xcrun simctl bootstatus "$device" -b
    xcrun simctl install "$device" "$app"
    xcrun simctl launch "$device" "$bundle"
    dir=$(xcrun simctl get_app_container "$device" "$bundle" data)/Documents
    for i in $(seq 1 90); do if test -e "$dir/done";then break;fi;sleep 1;done
    cp "$dir"/*.png "$SHOTS"
    test -e "$dir/done"
    xcrun simctl uninstall "$device" "$bundle"
    xcrun simctl shutdown "$device"
  fi
done
