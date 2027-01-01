# es-codex

Real Codex sessions inside Electric Sheep. This service sits in front of the opencode daemon on a loopback port,
serves the same session API, and answers for Codex sessions itself. Everything else goes straight through.

```
Editspace, phone, `es`, dashboard ──> es-codex :4098 ──> opencode daemon :4096
                                          │
                                          └──> codex app-server (one, on a local socket)
```

- Codex's models are a provider named `codex`. A session started with one, in Editspace or with
  `es agent spawn --model codex/<model>`, is a Codex session with Codex's own tools, sandbox and sign-in.
- A Codex session has a normal `ses_…` id, so `es mail`, lanes, interrupts and permission cards work as they do for
  opencode sessions.
- Turns run in the Codex program, not here. Restarting this service leaves them running and picks them up again.

## Reporting to Porter

Every Codex session gets three tools, tied to its own identity: `report_progress`, `ask_porter` and `hand_over`. They
send `es mail` to the Front Desk, or answer the mail that asked for the work. A turn that another agent's mail started
and that ends without a report has its last message sent for it. Sessions a person started report only when told to.

## Install (ygnium)

Codex must be installed and signed in (`codex login`).

```
script/es-ship codex on     # build, start under launchd, point Editspace, the dashboard and agents at it
script/es-ship status
script/es-ship codex off    # point everything back at the daemon and remove the service
```

Later ships rebuild and restart it. The log is `~/.local/share/es-codex/service.log`; the Codex program's is `codex.log`
beside it. After upgrading Codex, `es-codex stop` makes the next turn start the new version.

## Terminal

`es-codex open [session]` joins a session in Codex's own terminal interface; both views show the same turns.
`es-codex list` names them. The binary is `~/.local/share/es-ship/codex/current`.

## Not there yet

Fork, aside, recover, retry and hand-off of a Codex session answer 400 with the reason. Failed Codex turns are not in the
failures list. Editspace has no button for the terminal.

## Settings

| Variable | Default |
| --- | --- |
| `ES_CODEX_PORT` | `4098` |
| `ES_CODEX_UPSTREAM` | `http://127.0.0.1:4096` (loopback only) |
| `ES_CODEX_STATE` | `~/.local/share/es-codex` |
| `ES_CODEX_SOCKET` | `codex.sock` in the state folder |
| `ES_CODEX_BIN` | `codex` |
| `ES_BIN` | `es` |
| `ES_FRONTDESK_EDITSPACE` | `opencode` |

## Tests

`bun test` runs the real Codex program against a stand-in model; without `codex` on the PATH (or `ES_CODEX_TEST_BIN`)
those tests are skipped. `ES_CODEX_TEST_ES=~/dotfiles/bin/es` adds the run over real Electric Sheep mail.
