#!/bin/sh
# Simulator journey: fixture + gateways, then the XCUITest against them. Touches no real service.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
export DEVELOPER_DIR=${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}
run=${ES_IOS_RUN:-$here/build/run}; mkdir -p "$run"; rm -f "$run"/*.json "$run"/*.png
ES_IOS_RUN=$run node "$here/test/serve.mjs" > "$run/serve.log" 2>&1 & serve=$!
trap 'kill $serve 2>/dev/null || true' EXIT
for i in $(seq 60); do [ -f "$run/endpoints.json" ] && break; sleep 0.5; done
[ -f "$run/endpoints.json" ] || { cat "$run/serve.log"; exit 1; }
cd "$here" && /opt/homebrew/bin/xcodegen generate -q
TEST_RUNNER_ES_IOS_RUN="$run" xcodebuild test -project ElectricSheep.xcodeproj -scheme ElectricSheep -destination "platform=iOS Simulator,name=${SIM:-iPhone 18 Pro}" \
  -derivedDataPath build/dd -resultBundlePath "$run/journey-$(date +%s).xcresult" CODE_SIGNING_ALLOWED=NO
