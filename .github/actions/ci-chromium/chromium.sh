#!/bin/sh
# The steps of the ci-chromium action: key names the cache, start installs the browser and starts it once, and wait ends
# when the system packages are in.
set -eu

folder=${RUNNER_TEMP:?}/ci-chromium
packages_log=$folder/packages.log
status=$folder/status

fail() {
  echo "::error::$1" >&2
  exit 1
}

key() {
  version=$(node -p "JSON.parse(require('node:fs').readFileSync('package-lock.json', 'utf8')).packages['node_modules/playwright-core'].version")
  case "$version" in
    '' | [!0-9]* | *[!0-9A-Za-z.-]*) fail "package-lock.json names no usable playwright-core version: $version" ;;
  esac
  echo "key=chromium-shell-$RUNNER_OS-$RUNNER_ARCH-$version" >> "$GITHUB_OUTPUT"
}

starts() {
  node --input-type=module -e "import { chromium } from '@playwright/test'; await (await chromium.launch()).close()"
}

start() {
  mkdir -p "$folder"
  rm -f "$status"
  # apt takes longer than anything a job does before its first test, so it runs beside that. The new name comes last, so a
  # reader never sees half a status.
  nohup sh -c '
    code=0
    npx --no-install playwright install-deps chromium || code=$?
    echo "$code" > "$0.new"
    mv "$0.new" "$0"
  ' "$status" > "$packages_log" 2>&1 < /dev/null &

  npx --no-install playwright install --only-shell chromium
  if ! starts 2> /dev/null; then
    echo 'Chromium does not start without its system packages.'
    wait_for_packages
    starts
  fi
}

wait_for_packages() {
  [ -d "$folder" ] || fail 'The ci-chromium action has not run in this job.'
  waited=0
  while [ ! -f "$status" ]; do
    if [ "$waited" -ge 300 ]; then
      cat "$packages_log" >&2
      fail 'The system packages of Chromium were not in after 300 seconds.'
    fi
    sleep 1
    waited=$((waited + 1))
  done
  if [ "$(cat "$status")" != 0 ]; then
    cat "$packages_log" >&2
    fail 'The system packages of Chromium could not be installed.'
  fi
  echo "Waited $waited s for the system packages of Chromium."
}

case "${1:-}" in
  key) key ;;
  start) start ;;
  wait) wait_for_packages ;;
  *) fail 'Usage: chromium.sh key | start | wait' ;;
esac
