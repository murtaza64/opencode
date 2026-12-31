#!/bin/sh
# Press and talk: SheepKit relay tests and the watch simulator journey against the fixture Porter.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
export DEVELOPER_DIR=${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}
run=${ES_IOS_RUN:-$here/build/porter-run}; mkdir -p "$run"; rm -f "$run"/porter.json "$run"/*.png
ES_IOS_RUN=$run node "$here/test/porter-serve.mjs" > "$run/serve.log" 2>&1 & serve=$!
trap 'kill $serve 2>/dev/null || true' EXIT
for i in $(seq 120); do [ -f "$run/porter.json" ] && break; sleep 0.5; done
[ -f "$run/porter.json" ] || { cat "$run/serve.log"; exit 1; }
(cd "$here/SheepKit" && ES_PORTER_RUN=$run swift test)
cd "$here" && /opt/homebrew/bin/xcodegen generate -q
TEST_RUNNER_ES_IOS_RUN="$run" xcodebuild test -project ElectricSheep.xcodeproj -scheme ElectricSheepWatch \
  -destination "platform=watchOS Simulator,name=${WATCH_SIM:-Apple Watch Series 12 (46mm)}" \
  -derivedDataPath build/dd -resultBundlePath "$run/watch-$(date +%s).xcresult" CODE_SIGNING_ALLOWED=NO ${ONLY:+-only-testing:$ONLY}
