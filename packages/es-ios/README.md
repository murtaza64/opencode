# Electric Sheep for iPhone and Apple Watch

Native SwiftUI client for a paired es gateway. It mirrors the Android Desk app
(`packages/es-android-native`): the same contracts and the same rules, ported into `SheepKit`.

- **SheepKit** (Swift package; iOS 17, watchOS 10, macOS 14): the gateway client (per-origin
  cookie jar, Origin and `X-Attention-CSRF` on writes, an operator session for attention writes,
  Cloudflare Access tokens sent only to their own origin), the API, the fleet, agent, report and PR
  rules, pin sync (`es-pins/1`), and the Watch wire format.
- **ElectricSheep** (iPhone): Work / Agents / Decisions / PRs tabs and a Front Desk on every tab.
  Also: multi-host Work Desk, decision sheet with fixed command ids, agent transcript with a
  durable outbox (steer or queue, retry with the same request id), permission and question replies,
  New session, reports in a sandboxed WKWebView plus a PDFKit reader, pins, background refresh,
  and local notifications for new decisions. Credentials live in the Keychain, on this device only.
- **ElectricSheepWatch**: decisions (answer, snooze), working agents, and Ask the desk. The Watch
  holds no credentials. It shows the iPhone's snapshot (WatchConnectivity application context)
  and asks the iPhone to act. Each command has a fixed id, so a re-delivered command never runs twice.

## Build and test

```sh
xcodegen generate                       # ElectricSheep.xcodeproj (git-ignored)
(cd SheepKit && swift test)             # rules and contracts
test/journey.sh                         # XCUITest on the iPhone simulator, against the Android
                                        # fixture behind real es gateways (test/serve.mjs)
```

Use Xcode's toolchain (`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`) if
`xcode-select` points at the Command Line Tools. The Debug build accepts `-sheep.origin`,
`-sheep.code` and `-sheep.reset` launch arguments, for simulator journeys only.

Signing: set `DEVELOPMENT_TEAM` in `project.yml` to install on a device. The app group and
bundle ids are `ai.opencode.sheep` and `ai.opencode.sheep.watchkitapp`.
