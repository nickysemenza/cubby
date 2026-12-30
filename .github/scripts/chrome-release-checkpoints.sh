# Sourced by each Chrome release gate after checking that the checkout is current.
read_chrome_release() {
  local response status
  response="$(mktemp)"
  if ! status="$(curl -sS -o "$response" -w '%{http_code}' \
    -H "Authorization: Bearer ${GH_TOKEN}" \
    -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/${GITHUB_REPOSITORY}/releases/tags/chrome-latest")"; then
    rm -f "$response"
    return 1
  fi
  case "$status" in
    200)
      if ! jq -ce 'select(.assets | type == "array")' "$response"; then
        echo "::error::Invalid chrome-latest release metadata" >&2
        rm -f "$response"
        return 1
      fi
      ;;
    404) printf '%s\n' '{"assets":[]}' ;;
    *) echo "::error::Failed to query chrome-latest release (HTTP ${status})" >&2
       rm -f "$response"
       return 1 ;;
  esac
  rm -f "$response"
}

chrome_release_has_asset() {
  jq -e --arg name "$2" 'any(.assets[]; .name == $name)' <<< "$1" > /dev/null
}

chrome_updater_checkpoint() {
  if chrome_release_has_asset "$1" cubby-capture-updater &&
     chrome_release_has_asset "$1" updater-commit.txt; then
    local checkpoint
    checkpoint="$(gh release download chrome-latest --pattern updater-commit.txt --output -)" || return
    tr -d '[:space:]' <<< "$checkpoint"
  fi
}

chrome_extension_checkpoint() {
  if chrome_release_has_asset "$1" latest.json; then
    gh release download chrome-latest --pattern latest.json --output -
  else
    printf '%s\n' '{}'
  fi
}
