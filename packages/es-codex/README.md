# es-codex

Real Codex and Claude Code sessions inside Electric Sheep. This service sits in front of the opencode daemon on a
loopback port, serves the same session API, and answers for those sessions itself. Everything else goes straight through.

```
Editspace, phone, `es`, dashboard ──> es-codex :4098 ──> opencode daemon :4096
                                          │
                                          ├──> codex app-server (one, on a local socket)
                                          └──> claude (one per open session, each behind a small holder process)
```

- Each program's models are a provider, `codex` and `claude-code`. A session started with one, in Editspace or with
  `es agent spawn --model codex/<model>` or `--model claude-code/sonnet`, is a real session of that program, with its own
  tools, settings and sign-in.
- Such a session has a normal `ses_…` id, so `es mail`, lanes, interrupts and permission cards work as they do for
  opencode sessions.
- Turns run in the program, not here. Restarting this service leaves them running and picks them up again.
- "Always" on a permission card lasts for that session. Nothing is written into the project's settings.

`src/driver.ts` holds what both share: messages, parts, mail receipts, permission cards and the order of turns.
`src/codex.ts` and `src/claude.ts` each talk to their program. `src/hold.ts` keeps one `claude` alive across restarts.

### Claude Code

It runs the installed `claude`, unchanged, over the same protocol its Agent SDK uses, with whatever sign-in `claude`
itself has. Signed in with a Claude plan, sessions count against the plan's limits. To pay by API key instead, give
Claude Code an API key (`apiKeyHelper` in `~/.claude/settings.json`); this service never reads or stores a sign-in.

An idle session's process closes after 30 minutes and the next message resumes the conversation. Loops and reminders
that Claude set inside a session end with its process.

## Reporting to Porter

Every session gets three tools, tied to its own identity: `report_progress`, `ask_porter` and `hand_over`. They
send `es mail` to the Front Desk, or answer the mail that asked for the work. A turn that another agent's mail started
and that ends without a report has its last message sent for it, after any helpers it left working are done. Sessions a person started report only when told to.

## Install (ygnium)

Codex must be installed and signed in (`codex login`). Claude Code is offered when `claude` is on the PATH.

```
script/es-ship codex on     # build, start under launchd, point Editspace, the dashboard and agents at it
script/es-ship codex update # build and restart only this service; running turns go on
script/es-ship status
script/es-ship codex off    # point everything back at the daemon and remove the service
```

Later ships rebuild and restart it. The log is `~/.local/share/es-codex/service.log`; the Codex program's is `codex.log`
beside it. After upgrading Codex, `es-codex stop` makes the next turn start the new version.

## Terminal

`es-codex open [session]` opens a session in its own program's terminal interface, and `es-codex list` names them. The
binary is `~/.local/share/es-ship/codex/current`.

- Codex: both views are live and show the same turns.
- Claude Code: one program at a time has the conversation. Electric Sheep lets go while the terminal is open, and messages
  sent meanwhile wait for it to close. What was said in the terminal is remembered by Claude but not shown in Editspace.

## Not there yet

Fork, aside, recover, retry and hand-off of these sessions answer 400 with the reason. Failed turns are not in the
failures list. Editspace has no button for the terminal.

## Settings

| Variable | Default |
| --- | --- |
| `ES_CODEX_PORT` | `4098` |
| `ES_CODEX_UPSTREAM` | `http://127.0.0.1:4096` (loopback only) |
| `ES_CODEX_STATE` | `~/.local/share/es-codex` |
| `ES_CODEX_SOCKET` | `codex.sock` in the state folder |
| `ES_CODEX_BIN` | `codex` |
| `ES_CLAUDE_BIN` | `claude` |
| `ES_BIN` | `es` |
| `ES_FRONTDESK_EDITSPACE` | `opencode` |

## Tests

`bun test` runs the real Codex and Claude Code programs against a stand-in model; without one of them on the PATH (or
`ES_CODEX_TEST_BIN`, `ES_CLAUDE_TEST_BIN`) its tests are skipped. `ES_CODEX_TEST_ES=~/dotfiles/bin/es` adds the run over
real Electric Sheep mail. Nothing signs in and nothing leaves the machine.
