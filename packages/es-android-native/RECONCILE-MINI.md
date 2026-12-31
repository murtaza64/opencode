# Reconciling the Mini's Desk 0.1.22–0.1.28 with the laptop stack

Desk 0.1.22–0.1.28 (versionCode 31–46) were built on the Mini and **not pushed**. The Mini is
offline for several days, so the laptop went ahead from the pushed `0.1.21.1` (spolz, vc25) with:

| change | issue | what |
|---|---|---|
| mlzpx | dotfiles#259 | Reports from every paired host (`Route.Surface(key)`, `Route.Reports`, host-qualified `Reports.key`), in-app PDF reader (HEAD probe + same-prefix `.pdf` interception; the gateway CSP sandbox blocks downloads) |
| tttxo | dotfiles#260 | Work / Agents / Decisions / PRs tabs, Front Desk action on every tab (`TopRow`), PRs tab from `threads[].prs` + `unattached_prs`, New session sheet (`ses_phone_<20hex>`), per-tab scroll state |
| okkvk | dotfiles#268 | Pins sync with each Work host's pin store (`es-pins/1`, `/es/api/pins`), one-time import with `migrate: true`, local fallback when the host lacks the route |

## When the Mini is back

1. `jj git fetch` on the Mini first, then push its 0.1.22–0.1.28 heads as-is (do not rebase there).
2. On whichever machine reconciles: rebase the laptop stack (mlzpx → tttxo → okkvk) onto the
   Mini's tip, not the other way round — the Mini line is the shipped one (it is on the phone).
3. Likely conflict hot spots, by file:
   - `DeskStore.kt` — every change here touches it (surfaces map, `statesByOrigin`, pin sync).
   - `ui/HomeScreen.kt` — #260 restructures the tabs and extracts `TopRow`; if the Mini line
     also reworked Pulse or the tab bar, keep the Mini layout and re-apply the tab split on top.
   - `Nav.kt` — `Tabs` constants and `Route.Surface(key)` replaced `Route.Surface(id)`.
   - `test/emulator.mjs` / `realdata.mjs` — tag renames `tab-desk→tab-work`, `tab-needs→tab-decisions`.
   - `test/fixture.mjs` — Mini shape gained surfaces; HEAD no longer counts as a write.
4. If the Mini line already did any of #259/#260/#268, drop the laptop change for it and keep only
   the parts the Mini lacks; the issues carry the acceptance notes.
5. Versions: these laptop changes keep `0.1.21.1`/vc25. After rebasing, bump past the Mini's
   vc46 (e.g. vc47 `0.1.29`). The laptop debug signer differs from the Mini's (1318c547), so a
   laptop-built APK cannot upgrade the phone in place: build the release from the Mini or with its key.

## Evidence on the laptop (2026-12-31)

- Unit tests: 244, 0 failures (baseline 228 at 0.1.21.1).
- Emulator suite (`test/emulator.mjs`, headless `lab-phone` on emulator-5590) at the okkvk tip: 33 steps, ALL PASS.
- Pin sync has unit coverage only: this base's es-desktop gateway has no `/es/api/pins` routes (dev has them).
