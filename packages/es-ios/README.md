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

## Press and talk (watch → Porter)

The watch's first page is the ask screen: one button, also pressed by double pinch (watchOS 11).
1. Pinch: the app records in-app AAC. Pinch again, or 2 s of silence, stops it.
2. The iPhone transcribes the clip on the host with `POST /__es/voice/transcribe` (whisper.cpp).
   If the host can't transcribe, the watch switches to its own dictation and says so.
3. The transcript shows for 1.5 s with Cancel, then is queued into Porter's own session, the
   one named by `GET /es/api/frontdesk/pointer`. It never creates a session; with no pointer, the
   watch says Porter isn't reachable.
4. The iPhone follows that session until this request's reply is finished. Only assistant
   messages whose parentID is this request's user message count. The iPhone relays the reply;
   the watch taps, shows it, speaks it and shows the seconds waited. A reply found after the
   iPhone was suspended is also posted as a notification.

Siri ("Porter", the app's alternative name) and the Smart Stack widget open the ask screen
listening. Test against the fixture Porter: `test/porter-journey.sh`. It runs the relay tests
against real gateways (dev's, with whisper; one with whisper hidden; this branch's older one) and
the watch simulator journey.

## Home network first, Cloudflare as fallback

One pairing and one host id, with two addresses. `ROUTES.md` has the design, the measured fallback
delays and the Cloudflare plan (not yet done). Tests run on loopback only:
`sh test/route-journey.sh` runs the SheepKit route tests and the iPhone app over the pinned LAN
front (`../es-android/src/lan-front.ts`) and a fake Cloudflare Access edge.

## Pairing (no address to type)

On the Mac run `sheep-pair`: it opens a 10-minute window (one 10-character code, 5 tries),
shows a QR code and advertises the Mac over Bonjour (`_esheep._tcp`) until a phone pairs.

- Scan the QR code with the iPhone Camera → Open in Sheep: it pairs with nothing typed (the
  QR carries the Mac's key pin and the one-time code).
- Or open Sheep → Nearby → the Mac → type the code. The key is learnt on first contact and the
  code's proof is bound to it, so a relay with another key can't use the code.

The pairing is the Mac's key plus its `.local` name, not an address: it keeps working on any
network the iPhone and the Mac share. The LAN front (`../es-android/src/lan-front.ts`) listens on
every LAN interface's private address; unpaired devices get only health and the pairing request,
and the gateway's long-code pairing is not reachable from the LAN. On different networks (Mac at
home, iPhone on cellular) nothing connects until a Cloudflare route exists (ROUTES.md).
