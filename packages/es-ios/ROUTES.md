# One host, two routes: home network first, Cloudflare as fallback

Status: built and tested on loopback and in the simulator only. Nothing below has been installed,
opened or created. The Cloudflare part is a plan.

## Shape

```
iPhone ──LAN: https, self-signed cert pinned at pairing──▶ lan-front (Mac's home Wi-Fi IPv4:47143)
       │                                                     └─http─▶ gateway 127.0.0.1:47120
       └─CF: https + Access service token──▶ Cloudflare Access ─▶ cloudflared ─▶ oc-gate 127.0.0.1:4098
                                                                                    └─http─▶ gateway 127.0.0.1:47120
Watch ──WatchConnectivity──▶ iPhone   (the watch holds no cookie, no token, no route)
```

- **One pairing, one host id.** The link `sheep://pair?host=ygnium&lan=…&pin=…&cf=…` names the
  host (`ES_HOST_ID`) and both addresses. The pairing cookie is stored once, under the Cloudflare
  origin, and sent on both routes. The gateway's cookie is stateless (HMAC of the pairing code), so
  it is valid whichever route carries it. After pairing, the app checks that `/__es/host` reports
  the id the link names, and keeps nothing if it doesn't.
- **The Access token** is stored in the iPhone Keychain for the Cloudflare origin only. It is never
  sent on the LAN route (enforced in `Gateway.target` and tested), never sent to the watch, never
  put in a link and never logged.
- **The gateway stays on loopback.** `pairing.ts` still refuses LAN binds. `lan-front.ts` is the only
  process listening on the LAN, and it listens only while the default router's MAC matches the one
  recorded at setup.
- **Route choice.** When the phone is on Wi-Fi or Ethernet (`NWPathMonitor`), it probes
  `/__es/health` on the LAN front with no cookie and a 1.5 s timeout. A good probe is trusted for
  30 s. A failed probe skips LAN for 30 s, or for 5 min after a key mismatch. Any network change
  resets both.
- **Failover.** Reads, pairing and voice uploads move to the next route freely. A write moves only
  if none of its bytes were sent. Otherwise `uncertain`: `PorterRelay.ask` looks up the same request
  id's receipt on whichever route answers. Found: done. Known to be absent: one resend with the same
  id (Core deduplicates by requestID too). Nobody can say: `unknownDelivery` ("may or may not have
  it; not resending").

## Measured (loopback, SheepKit RouteTests)

| case | first call | next calls |
|---|---|---|
| LAN up | 5–6 ms (probe + request) | – |
| LAN refused (front closed) | 2–8 ms, then Cloudflare | 1–4 ms (LAN skipped 30 s) |
| LAN silent (blackhole) | 1.51 s, then Cloudflare | 2–4 ms |
| voice 48 KB + whisper | LAN 1.3–1.5 s, CF 1.3 s | – |
| event stream, 3 events 400 ms apart | arrive spread over ~805 ms on both routes (not buffered) | – |

## Cloudflare plan (not done)

Checked read-only on 31 Dec 2026:

- `murtaza.earth` is on Cloudflare (NS lewis/nucum).
- **There is a DNS wildcard.** Random labels and `sheep-ygnium.murtaza.earth` resolve to Cloudflare
  proxy addresses and answer **525** (the wildcard's origin fails the TLS handshake).
- **No Access application covers `sheep-ygnium`.** It answers 525, not Access's 302. By contrast,
  `agents.murtaza.earth` answers 302 to `frosty-pond-8fd5.cloudflareaccess.com`.
- A specific DNS record for `sheep-ygnium` overrides the wildcard for that name only.
- The Access dashboard isn't readable from here, so an Access app on a wildcard path that matches
  only some paths can't be ruled out. `/__es/health` was not challenged.
- No `~/.cloudflared` exists. `cloudflared` 2026.12.0 is installed.

**Order matters.** Create the Access app and its policy before the DNS route exists. Otherwise the
tunnel hostname would briefly be reachable without Access, though the pairing cookie would still be
required.

The steps are in the final report of the session that built this, and are repeated below.

### 1. Access application and service token (dashboard, or API with your own API token)

Dashboard: Zero Trust → Access → Service credentials → Service Tokens → Create.
- Name: `sheep-iphone`. Duration: 1 year is the default; it can be set shorter.
- The client secret is shown once. Type it into the iPhone app's pairing screen and nowhere else.

Zero Trust → Access → Applications → Add → Self-hosted.
- Name `sheep-ygnium`, domain `sheep-ygnium.murtaza.earth`, path empty.
- Policy: action **Service Auth**, include **Service Token = sheep-iphone**. Add no other rules.
- Leave the `agents` application alone.

API equivalent (`$CF_API_TOKEN` needs Access: Apps and Policies Edit and Access: Service Tokens
Edit; `$ACCOUNT` is your account id):

```sh
# token: prints client_id and client_secret ONCE. Copy the secret to the phone, don't store it here.
curl -s -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/access/service_tokens" \
  -H "Authorization: Bearer $CF_API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"name":"sheep-iphone","duration":"8760h"}' | jq '{id:.result.id, client_id:.result.client_id}'
# undo (revokes at once): curl -X DELETE …/access/service_tokens/$TOKEN_ID -H "Authorization: Bearer $CF_API_TOKEN"

curl -s -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/access/apps" \
  -H "Authorization: Bearer $CF_API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"name":"sheep-ygnium","domain":"sheep-ygnium.murtaza.earth","type":"self_hosted","session_duration":"24h"}' | jq '{id:.result.id, aud:.result.aud}'
# undo: curl -X DELETE …/access/apps/$APP_ID -H "Authorization: Bearer $CF_API_TOKEN"

curl -s -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/access/apps/$APP_ID/policies" \
  -H "Authorization: Bearer $CF_API_TOKEN" -H 'Content-Type: application/json' \
  --data "{\"name\":\"sheep-iphone only\",\"decision\":\"non_identity\",\"include\":[{\"service_token\":{\"token_id\":\"$TOKEN_ID\"}}]}"
# undo: deleted with the app
```

Revoke: delete the service token (immediate), or roll the pairing code on the Mac, which ends every
pairing on every route.

### 2. Tunnel

```sh
cloudflared tunnel login                         # browser: pick murtaza.earth; writes ~/.cloudflared/cert.pem
                                                 # undo: rm ~/.cloudflared/cert.pem
cloudflared tunnel create sheep-ygnium           # writes ~/.cloudflared/<UUID>.json (tunnel credential)
                                                 # undo: cloudflared tunnel delete sheep-ygnium
cat > ~/.cloudflared/sheep-ygnium.yml <<EOF
tunnel: <UUID>
credentials-file: $HOME/.cloudflared/<UUID>.json
ingress:
  - hostname: sheep-ygnium.murtaza.earth
    service: http://127.0.0.1:4098
  - service: http_status:404
EOF
cloudflared tunnel ingress validate --config ~/.cloudflared/sheep-ygnium.yml
cloudflared tunnel route dns sheep-ygnium sheep-ygnium.murtaza.earth   # CNAME → <UUID>.cfargotunnel.com, overrides the wildcard
                                                 # undo: delete that CNAME (dashboard DNS, or API DELETE /zones/$ZONE/dns_records/$ID)
```

### 3. Mac services (LaunchAgents; each one: `launchctl bootstrap gui/$UID <plist>`, undo `launchctl bootout gui/$UID <plist>`)

| agent | command | listens |
|---|---|---|
| `ai.opencode.sheep.gateway` | `bun ~/opencode/packages/es-android/src/gateway.ts --port 47120` with `ES_GATEWAY_PUBLIC_ORIGIN=https://sheep-ygnium.murtaza.earth ES_HOST_ID=ygnium ES_HOST_LABEL=Ygnium` | 127.0.0.1:47120 |
| `ai.opencode.sheep.gate` | `oc-gate` with `OC_GATE_PORT=4098 OC_GATE_AUTH=cloudflare OC_GATE_CF_TEAM=https://frosty-pond-8fd5.cloudflareaccess.com OC_GATE_CF_AUD=<aud> OC_GATE_CF_SERVICE_TOKENS=<client id> OC_GATE_ALLOW=service:<client id> OC_GATE_UPSTREAM=http://127.0.0.1:47120 OC_GATE_ES_UPSTREAM=off` | 127.0.0.1:4098 |
| `ai.opencode.sheep.tunnel` | `cloudflared --config ~/.cloudflared/sheep-ygnium.yml tunnel run` | outbound only |
| `ai.opencode.sheep.lanfront` | `bun ~/opencode/packages/es-android/src/lan-front.ts --upstream http://127.0.0.1:47120 --home-router <router MAC>` | home Wi-Fi IPv4:47143, only on the home network |

The gateway has to be dev's build or later. This branch's base gateway has no pointer route and no
transcribe route.

### Through Cloudflare (unverified until the tunnel exists)

- Event streams: Cloudflare cuts idle responses after about 100 s. The dashboard sends a comment
  every 25 s and es-desktop's appearance stream pings every 25 s, so both stay well inside the
  limit. Cloudflare passes `text/event-stream` through unbuffered.
- Voice upload: 16 kHz mono wav is about 32 KB/s, so a 60 s clip is about 1.9 MB. The Free plan's
  request body limit is 100 MB.
- The tunnel adds latency, which hasn't been measured.
