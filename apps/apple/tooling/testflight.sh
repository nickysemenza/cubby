#!/usr/bin/env bash
# Archive, verify, and export/upload one Cubby Apple app platform. GitHub
# Actions owns runner credentials and runs one job per platform (see
# .github/workflows/apple-testflight.yaml); this script owns the Xcode
# contract. The marketing version comes from the generated project settings;
# RELEASE_VERSION is what the planner expects them to carry.
set -euo pipefail

usage() {
  echo "usage: $0 <ios|macos>" >&2
  echo "env: RELEASE_VERSION RELEASE_BUILD_NUMBER TESTFLIGHT_OUTPUT_DIR PROFILES_JSON" >&2
  echo "     ASC_API_KEY_PATH APP_STORE_CONNECT_KEY_ID APP_STORE_CONNECT_ISSUER_ID" >&2
  echo "     GITHUB_TOKEN plus the run's GITHUB_* variables (the pre-upload guard)" >&2
  echo "  (iOS also needs IOS_LIVE_ACTIVITY_PROFILES_JSON)" >&2
  echo "  (macOS also needs MAC_INSTALLER_SIGNING_CERTIFICATE)" >&2
}

if [[ $# -ne 1 ]]; then
  usage
  exit 2
fi
platform="$1"
case "$platform" in
  ios | macos) ;;
  *)
    usage
    exit 2
    ;;
esac

require() {
  local variable
  for variable in "$@"; do
    [[ -n "${!variable:-}" ]] || {
      echo "error: required environment variable $variable is empty" >&2
      exit 1
    }
  done
}

require RELEASE_VERSION RELEASE_BUILD_NUMBER TESTFLIGHT_OUTPUT_DIR PROFILES_JSON NOTIFICATION_PROFILES_JSON \
  SAFARI_EXTENSION_PROFILES_JSON ASC_API_KEY_PATH APP_STORE_CONNECT_KEY_ID APP_STORE_CONNECT_ISSUER_ID

# `pnpm generate` writes both from packages/schemas/src/values/apple-app-identity.ts.
xcconfig_value() {
  sed -n "s/^$1 = //p" apps/apple/Generated/AppleVersion.xcconfig
}
team_id="$(xcconfig_value DEVELOPMENT_TEAM)"
bundle_id="$(xcconfig_value CUBBY_APP_BUNDLE_IDENTIFIER)"
readonly team_id bundle_id
if [[ -z "$team_id" || -z "$bundle_id" ]]; then
  echo "error: apps/apple/Generated/AppleVersion.xcconfig lacks the team or bundle id; run pnpm generate" >&2
  exit 1
fi
readonly notification_bundle_id="$bundle_id.NotificationService"
readonly safari_extension_bundle_id="$bundle_id.SafariExtension"
readonly live_activity_bundle_id="$bundle_id.LiveActivity"
readonly project="apps/apple/Cubby.xcodeproj"
readonly derived_data="$TESTFLIGHT_OUTPUT_DIR/DerivedData"
readonly ios_archive="$TESTFLIGHT_OUTPUT_DIR/Cubby-iOS.xcarchive"
readonly macos_archive="$TESTFLIGHT_OUTPUT_DIR/Cubby-macOS.xcarchive"
mkdir -p "$TESTFLIGHT_OUTPUT_DIR"

resolve_profile() {
  local profiles="$1"
  local expected_name="$2"
  local expected_type="$3"
  local extension="$4"
  local profile_bundle_id="${5:-$bundle_id}"
  local matches uuid path decoded identifier_key profile_app_identifier associated_domains capability

  matches="$(jq --arg name "$expected_name" --arg type "$expected_type" \
    '[.[] | select(.name == $name and .type == $type)] | length' <<< "$profiles")"
  [[ "$matches" == "1" ]] || {
    echo "error: expected exactly one active $expected_type profile named '$expected_name'; found $matches" >&2
    exit 1
  }

  uuid="$(jq -r --arg name "$expected_name" --arg type "$expected_type" \
    '.[] | select(.name == $name and .type == $type) | .udid' <<< "$profiles")"
  path="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles/${uuid}.${extension}"
  [[ -f "$path" ]] || {
    echo "error: downloaded profile was not installed at $path" >&2
    exit 1
  }

  decoded="$TESTFLIGHT_OUTPUT_DIR/${uuid}.plist"
  security cms -D -i "$path" > "$decoded"
  [[ "$(plutil -extract Name raw -o - "$decoded")" == "$expected_name" ]]
  [[ "$(plutil -extract TeamIdentifier.0 raw -o - "$decoded")" == "$team_id" ]]
  identifier_key="application-identifier"
  [[ "$expected_type" == "MAC_APP_STORE" ]] && identifier_key="com.apple.application-identifier"
  profile_app_identifier="$(
    /usr/libexec/PlistBuddy -c "Print :Entitlements:$identifier_key" "$decoded"
  )"
  [[ "$profile_app_identifier" == "$team_id.$profile_bundle_id" ]]
  if [[ "$profile_bundle_id" == "$bundle_id" ]]; then
    if [[ "$expected_type" == "IOS_APP_STORE" ]]; then
      for capability in healthkit healthkit.background-delivery; do
        if [[ "$(/usr/libexec/PlistBuddy -c "Print :Entitlements:com.apple.developer.$capability" "$decoded" 2>/dev/null)" != true ]]; then
          echo "error: regenerate the Cubby iOS App Store profile with $capability enabled" >&2
          exit 1
        fi
      done
    fi
    # App Store profiles authorize the capability with `*`; the signed app's
    # entitlements retain the exact applinks domain from the target.
    associated_domains="$(
      /usr/libexec/PlistBuddy \
        -c 'Print :Entitlements:com.apple.developer.associated-domains' "$decoded"
    )"
    grep -Eq '^\*$|applinks:cubby\.nickysemenza\.com' <<< "$associated_domains"
  fi

  printf '%s' "$uuid"
}

resolve_live_activity_profile() {
  resolve_profile "$IOS_LIVE_ACTIVITY_PROFILES_JSON" \
    "AppStore $live_activity_bundle_id iOS" IOS_APP_STORE mobileprovision "$live_activity_bundle_id"
}

write_export_options() {
  local path="$1"
  local profile_uuid="$2"
  local destination="upload"
  local installer_certificate="${3:-}"
  local live_activity_profile_uuid="${4:-}"

  printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' \
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">' \
    '<plist version="1.0"><dict/></plist>' > "$path"
  /usr/libexec/PlistBuddy -c "Add :destination string $destination" "$path"
  /usr/libexec/PlistBuddy -c 'Add :manageAppVersionAndBuildNumber bool false' "$path"
  /usr/libexec/PlistBuddy -c 'Add :method string app-store-connect' "$path"
  /usr/libexec/PlistBuddy -c 'Add :provisioningProfiles dict' "$path"
  /usr/libexec/PlistBuddy -c "Add :provisioningProfiles:$bundle_id string $profile_uuid" "$path"
  if [[ -n "$live_activity_profile_uuid" ]]; then
    /usr/libexec/PlistBuddy \
      -c "Add :provisioningProfiles:$live_activity_bundle_id string $live_activity_profile_uuid" "$path"
  fi
  /usr/libexec/PlistBuddy -c "Add :provisioningProfiles:$notification_bundle_id string $notification_profile_uuid" "$path"
  /usr/libexec/PlistBuddy -c "Add :provisioningProfiles:$safari_extension_bundle_id string $safari_extension_profile_uuid" "$path"
  /usr/libexec/PlistBuddy -c 'Add :signingCertificate string Apple Distribution' "$path"
  /usr/libexec/PlistBuddy -c 'Add :signingStyle string manual' "$path"
  /usr/libexec/PlistBuddy -c "Add :teamID string $team_id" "$path"
  /usr/libexec/PlistBuddy -c 'Add :testFlightInternalTestingOnly bool true' "$path"
  /usr/libexec/PlistBuddy -c 'Add :uploadSymbols bool true' "$path"
  if [[ -n "$installer_certificate" ]]; then
    /usr/libexec/PlistBuddy -c "Add :installerSigningCertificate string $installer_certificate" "$path"
  fi
  plutil -lint "$path"
}

archive_platform() {
  local scheme="$1"
  local destination="$2"
  local archive="$3"
  local profile_uuid="$4"
  shift 4

  local source_packages="$PWD/apps/apple/SourcePackages"

  bash apps/apple/tooling/build-timing.sh "Archive $platform" xcodebuild archive \
    -project "$project" \
    -scheme "$scheme" \
    -configuration Release \
    -destination "$destination" \
    -archivePath "$archive" \
    -derivedDataPath "$derived_data" \
    -clonedSourcePackagesDirPath "$source_packages" \
    -onlyUsePackageVersionsFromResolvedFile \
    -skipPackagePluginValidation \
    -showBuildTimingSummary \
    CUBBY_PROVISIONING_PROFILE_SPECIFIER="$profile_uuid" \
    CURRENT_PROJECT_VERSION="$RELEASE_BUILD_NUMBER" \
    COMPILER_INDEX_STORE_ENABLE=NO \
    COMPILATION_CACHE_CAS_PATH="$derived_data/CompilationCache.noindex" \
    COMPILATION_CACHE_ENABLE_CACHING=YES \
    SWIFT_COMPILATION_MODE=singlefile \
    SWIFT_ENABLE_PREFIX_MAPPING=YES \
    SWIFT_OTHER_PREFIX_MAPPINGS="$source_packages=/^packages" \
    CLANG_ENABLE_PREFIX_MAPPING=YES \
    CLANG_OTHER_PREFIX_MAPPINGS="$source_packages=/^packages" \
    "$@"
}

verify_archive() {
  local archive="$1"
  local app="$2"
  local info="$3"
  local privacy_manifest="$4"
  local embedded_profile="$5"
  local check_macos_category="${6:-false}"

  [[ -d "$app" ]]
  # The archive must carry the planned APPLE_MARKETING_VERSION, which the plan
  # checked is not older than the server minimum (else HTTP 426 on writes).
  [[ "$(plutil -extract CFBundleShortVersionString raw -o - "$info")" == "$RELEASE_VERSION" ]] || {
    echo "error: $info does not carry the planned version $RELEASE_VERSION" >&2
    exit 1
  }
  [[ "$(plutil -extract CFBundleVersion raw -o - "$info")" == "$RELEASE_BUILD_NUMBER" ]]
  [[ -f "$privacy_manifest" && -f "$embedded_profile" ]]
  # v1.0.7 archived fine but App Store Connect rejected the upload (90360)
  # because the Live Activity extension had no CFBundleDisplayName.
  local extension extension_info extension_bundle_id
  local expected_keychain_group="$team_id.com.nickysemenza.cubby.shared"
  local safari_extension_count=0
  while IFS= read -r -d '' extension; do
    extension_info="$extension/Info.plist"
    [[ -f "$extension_info" ]] || extension_info="$extension/Contents/Info.plist"
    [[ -n "$(plutil -extract CFBundleDisplayName raw -o - "$extension_info" 2>/dev/null || true)" ]] || {
      echo "error: $extension_info is missing CFBundleDisplayName" >&2
      exit 1
    }
    extension_bundle_id="$(plutil -extract CFBundleIdentifier raw -o - "$extension_info" 2>/dev/null || true)"
    if [[ "$extension_bundle_id" == "$safari_extension_bundle_id" ]]; then
      safari_extension_count=$((safari_extension_count + 1))
      local safari_res="$extension"
      [[ -d "$extension/Contents/Resources" ]] && safari_res="$extension/Contents/Resources"
      for required_file in manifest.json background.js icon.svg wasm/cubby_capture_bg.wasm; do
        [[ -f "$safari_res/$required_file" ]] || {
          echo "error: $extension is missing Safari Web Extension resource $required_file" >&2
          exit 1
        }
      done
    fi
    if [[ "$extension_bundle_id" == "$safari_extension_bundle_id" || "$extension_bundle_id" == "$live_activity_bundle_id" ]]; then
      local app_keychain_group ext_keychain_group
      app_keychain_group="$(plutil -extract CubbySharedKeychainGroup raw -o - "$info" 2>/dev/null || true)"
      ext_keychain_group="$(plutil -extract CubbySharedKeychainGroup raw -o - "$extension_info" 2>/dev/null || true)"
      [[ "$app_keychain_group" == "$expected_keychain_group" ]] || {
        echo "error: $info CubbySharedKeychainGroup is '$app_keychain_group', expected '$expected_keychain_group'" >&2
        exit 1
      }
      [[ "$ext_keychain_group" == "$expected_keychain_group" ]] || {
        echo "error: $extension_info CubbySharedKeychainGroup is '$ext_keychain_group', expected '$expected_keychain_group'" >&2
        exit 1
      }
    fi
  done < <(find "$app" -name '*.appex' -type d -print0)
  [[ "$safari_extension_count" -eq 1 ]] || {
    echo "error: expected 1 embedded Safari extension ($safari_extension_bundle_id) in $app, found $safari_extension_count" >&2
    exit 1
  }
  codesign --verify --deep --strict --verbose=2 "$app"
  find "$archive/dSYMs" -name '*.dSYM' -print -quit | grep -q .
  xcrun dwarfdump --uuid "$archive/dSYMs/Cubby.app.dSYM"

  if [[ "$check_macos_category" == "true" ]]; then
    # v1.0.3 shipped a macOS archive with no App Store category: Apple
    # rejects a macOS submission whose Info.plist is missing
    # LSApplicationCategoryType, but xcodebuild only surfaces that at
    # export/upload time. Catch it here instead, right after archiving.
    local category
    category="$(plutil -extract LSApplicationCategoryType raw -o - "$info" 2>/dev/null || true)"
    [[ -n "$category" ]] || {
      echo "error: $info is missing LSApplicationCategoryType" >&2
      exit 1
    }
  fi
}

export_platform() {
  local archive="$1"
  local output="$2"
  local options="$3"
  bash apps/apple/tooling/build-timing.sh "Export and upload $platform" xcodebuild -exportArchive \
    -archivePath "$archive" \
    -exportPath "$output" \
    -exportOptionsPlist "$options" \
    -authenticationKeyPath "$ASC_API_KEY_PATH" \
    -authenticationKeyID "$APP_STORE_CONNECT_KEY_ID" \
    -authenticationKeyIssuerID "$APP_STORE_CONNECT_ISSUER_ID"
}

export_options="$TESTFLIGHT_OUTPUT_DIR/ExportOptions-$platform.plist"
case "$platform" in
  ios)
    require IOS_LIVE_ACTIVITY_PROFILES_JSON
    profile_uuid="$(resolve_profile "$PROFILES_JSON" "AppStore $bundle_id iOS" IOS_APP_STORE mobileprovision)"
    live_activity_profile_uuid="$(resolve_live_activity_profile)"
    notification_profile_uuid="$(resolve_profile "$NOTIFICATION_PROFILES_JSON" "AppStore Cubby Notification Service iOS" IOS_APP_STORE mobileprovision "$notification_bundle_id")"
    safari_extension_profile_uuid="$(resolve_profile "$SAFARI_EXTENSION_PROFILES_JSON" "AppStore Cubby Safari Extension iOS" IOS_APP_STORE mobileprovision "$safari_extension_bundle_id")"
    archive_platform Cubby-iOS 'generic/platform=iOS' "$ios_archive" "$profile_uuid" \
      CUBBY_NOTIFICATION_PROVISIONING_PROFILE_SPECIFIER="$notification_profile_uuid" \
      CUBBY_SAFARI_EXTENSION_PROVISIONING_PROFILE_SPECIFIER="$safari_extension_profile_uuid" \
      CUBBY_LIVE_ACTIVITY_PROVISIONING_PROFILE_SPECIFIER="$live_activity_profile_uuid"
    verify_archive \
      "$ios_archive" \
      "$ios_archive/Products/Applications/Cubby.app" \
      "$ios_archive/Products/Applications/Cubby.app/Info.plist" \
      "$ios_archive/Products/Applications/Cubby.app/PrivacyInfo.xcprivacy" \
      "$ios_archive/Products/Applications/Cubby.app/embedded.mobileprovision"
    write_export_options "$export_options" "$profile_uuid" "" "$live_activity_profile_uuid"
    archive="$ios_archive"
    ;;
  macos)
    require MAC_INSTALLER_SIGNING_CERTIFICATE
    profile_uuid="$(resolve_profile "$PROFILES_JSON" "AppStore $bundle_id macOS" MAC_APP_STORE provisionprofile)"
    notification_profile_uuid="$(resolve_profile "$NOTIFICATION_PROFILES_JSON" "AppStore Cubby Notification Service macOS" MAC_APP_STORE provisionprofile "$notification_bundle_id")"
    safari_extension_profile_uuid="$(resolve_profile "$SAFARI_EXTENSION_PROFILES_JSON" "AppStore Cubby Safari Extension macOS" MAC_APP_STORE provisionprofile "$safari_extension_bundle_id")"
    archive_platform Cubby-macOS 'generic/platform=macOS' "$macos_archive" "$profile_uuid" \
      CUBBY_NOTIFICATION_PROVISIONING_PROFILE_SPECIFIER="$notification_profile_uuid" \
      CUBBY_SAFARI_EXTENSION_PROVISIONING_PROFILE_SPECIFIER="$safari_extension_profile_uuid" \
      ARCHS=arm64
    verify_archive \
      "$macos_archive" \
      "$macos_archive/Products/Applications/Cubby.app" \
      "$macos_archive/Products/Applications/Cubby.app/Contents/Info.plist" \
      "$macos_archive/Products/Applications/Cubby.app/Contents/Resources/PrivacyInfo.xcprivacy" \
      "$macos_archive/Products/Applications/Cubby.app/Contents/embedded.provisionprofile" \
      true
    write_export_options "$export_options" "$profile_uuid" "$MAC_INSTALLER_SIGNING_CERTIFICATE"
    archive="$macos_archive"
    ;;
esac

# Archiving takes long enough for another run to start; never upload a build
# number a newer run may already have used.
node apps/apple/tooling/apple-release.ts guard
mkdir -p "$TESTFLIGHT_OUTPUT_DIR/exports/$platform"
export_platform "$archive" "$TESTFLIGHT_OUTPUT_DIR/exports/$platform" "$export_options"
