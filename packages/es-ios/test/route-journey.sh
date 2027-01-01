#!/bin/sh
# One host, two routes, on loopback only: SheepKit route tests, then the iPhone app over the pinned
# LAN front and the fake Cloudflare edge (test/porter-serve.mjs). Touches no real service.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
export DEVELOPER_DIR=${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}
run=${ES_IOS_RUN:-$here/build/route-run}; mkdir -p "$run"; rm -f "$run"/porter.json "$run"/route-*.png
ES_IOS_RUN=$run node "$here/test/porter-serve.mjs" > "$run/serve.log" 2>&1 & serve=$!
trap 'kill $serve 2>/dev/null || true' EXIT
for i in $(seq 120); do [ -f "$run/porter.json" ] && break; sleep 0.5; done
[ -f "$run/porter.json" ] || { cat "$run/serve.log"; exit 1; }
(cd "$here/SheepKit" && ES_PORTER_RUN=$run swift test --filter 'RouteTests|PairingLinkTests|LocalPairingTests')
cd "$here" && /opt/homebrew/bin/xcodegen generate -q
TEST_RUNNER_ES_IOS_RUN="$run" xcodebuild test -project ElectricSheep.xcodeproj -scheme ElectricSheep -destination "platform=iOS Simulator,name=${SIM:-iPhone 18 Pro}" \
  -only-testing:ElectricSheepUITests/RouteJourneyTests -only-testing:ElectricSheepUITests/PairingJourneyTests -derivedDataPath build/dd -resultBundlePath "$run/route-$(date +%s).xcresult" CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-
