# Handover: porting the opencode fork onto upstream v2

Written 2026-12-31 for whoever continues this port. Everything here was checked
in this workspace unless it says otherwise.

## What this workspace is

- Continuation: jj lane `v2-port-handover`, based on `v2-port` at `mntts`.
  Use `jj` here, not `git`.
- It sits on `dev@upstream` (anomalyco/opencode `dev`, commit `7daf7e7199`,
  2026-12-31). Upstream's `v2` branch is fully merged into `dev`, so `dev` is
  the v2 mainline.
- The fork's live branch is `dev` in `~/opencode` (`176fb9a563`). It is not
  touched by anything here, and nothing here is pushed.
- Limits set by Murtaza that still stand: local commits only, no push, no
  change to the live fork, the running daemon, or `es` in dotfiles. Ask him
  before a push or a switch-over.

## Why a port and not a rebase

Upstream deleted `packages/opencode`, where the fork's server and core work
lived, and moved it to `packages/core`, `server`, `protocol`, `schema`,
`client`. A mechanical rebase of the fork's 1,063 commits exists as the
bookmark `rebase-upstream-dev`; every commit in it is conflicted and it does
not build. Keep it only as a reference for what the fork changed. The old
source of any feature is easiest to read from `dev`, e.g.
`git show dev:packages/opencode/src/session/supersession.ts` run in `~/opencode`.

Decisions Murtaza made along the way:

1. Port feature by feature onto v2, not conflict-by-conflict.
2. Server and core first. es-app comes after, as a rewrite on the v2 client
   focused on performance and responsiveness; it does not need to keep working
   meanwhile. A native macOS app is an idea on hold.
3. Use v2's own route shapes. No compatibility with the fork's old routes.
4. For the fork's old performance work, measure v2 first and bring back only
   what is still slow.

## What is ported

Changes on top of `dev@upstream`, oldest first (`jj log -r 'dev@upstream..@'`):

| Change | What it is |
|---|---|
| `kouxymxszunk` v2-port: carry fork-owned non-app files | `packages/es-android`, `packages/surface-bridge`, `prds/`, `script/fork-install.sh` copied from `dev`. Only install was checked; they are not typechecked or tested. `es-app`, `es-desktop` and `session-ui` are deliberately not carried. |
| `zmptqsyqwlus` umbrella session listing | `GET /api/umbrella/session?directory=`. Core: `packages/core/src/fork/umbrella.ts`, `SessionStore.listUnder`. |
| `spokkuovutvv` session supersession fence | `GET/POST/DELETE /api/session/:sessionID/supersede`. Core: `packages/core/src/session/supersession.ts`, hooks in `session/session.ts` (`open`) and `session/execution.ts` (`started`, `settled`). |
| `yomosmklnwrw` sourced agent mail | Mail is `POST /api/session/:sessionID/prompt` with `metadata.editspace_mail`. Receipts: `GET /api/session/:sessionID/mail`, `POST .../mail/:messageID/handle`. Core: `packages/core/src/session/mail.ts`, hooks in `runner/to-llm-message.ts` and `runner/llm.ts`. |
| `mnttsonqxppq` original handover | |
| `ksozs` palette | Duplicate of `vkwmu` (`0bef04e546`): `palette/artifacts` tracks wal-palette/1 scheme, not role values or revisions. |
| `vupww` agent settings | `a1fc1ebe6c`: `agents.<id>.instructions_exclude` and `compaction_threshold`, also accepted by v1 config migration. |
| `pvmyk` media | `3211dd4377`: `experimental.recent_media` replaces images/PDFs before the last two user prompts with text during replay. |
| `sollq` consecutive prompts | `2469270d1e`: `experimental.separate_prompts` prepends a stored UTC timestamp to each subsequent consecutive user prompt. |
| `wlokn` continuation notes | Triage and checks below. |

Every seam in an upstream file is marked with a `fork(<feature>)` comment;
`grep -rn 'fork(' packages/*/src` lists them.

Checked and found unnecessary on v2: the fork's PNG metadata fix
(`0584d3fc0e`). Upstream's image normalizer decodes PNGs with compressed
`zTXt`/`iTXt`/`iCCP` chunks, including corrupt and 64 MB ones.

### Behaviour that differs from the fork

- Both replay flags require explicit opt-in (e.g. `OPENCODE_FLAGS=recent_media,separate_prompts`). Unconditional changes broke runner expectations for steering, instruction updates and media retries. Keep defaults until testing those flows with the flags enabled. Adjacent steers count as separate prompts.
- Exclusions match absolute paths (`~/` expands) and URLs after shared discovery, including cwd guidance. They do not prevent fetching, explicit reads or retention of previously sent text.
- Threshold compares first and latest successful measured assistant token totals for the current provider after the last summary, excluding retained pre-summary messages. The model ceiling and auto-off switch still apply. Background precomputation uses the normal ceiling. Provider switches and native compactions need end-to-end checks.

- Umbrella: when umbrella roots nest, the innermost wins (the fork took the
  first in the file). `%` and `_` in paths match literally.
- Fence: an execution already running when the fence is requested finishes
  its work; the fork's own V2 path stopped it at the next step. Fenced
  sessions are refused through upstream's existing closed-session check, so
  the 409 is a plain `ConflictError` whose message names the successor; read
  the fence itself with `GET .../supersede`.
- Mail: the source travels in prompt metadata instead of a `source` field.
  "Presented" is recorded when the runner builds a model request containing
  the mail, before the provider answers.

### Known gaps in what is ported

- Fence: the two execution hooks (refuse to start when fenced, commit at
  settle) run inside the full runner test suite without failures but no test
  asserts them. Synthetic messages (`POST .../synthetic`) to a fenced session
  are still accepted.
- Mail: no test asserts the runner hook that records "presented", or that
  several waiting mails are delivered in one turn (this relies on v2
  delivering all pending steer items before the next model call). The fork's
  causal mail wake observations (`189750e612`) are not ported. Whether mail
  admitted to a session without a model uses the agent's configured model
  (`da362fa4ac`) was not compared with v2.
- The Rust client's generated API files (`packages/cli-rs/crates/api*`) are
  not regenerated for the new routes: `rustfmt` is not installed here.
- Callers in dotfiles (`es`, the dashboard) still use the fork's old routes.
  They need changing at switch-over, not before.

## What is left, in order

1. Palette: ported.
2. Agent settings: ported.
3. **Triage recommendations for Murtaza** (source comparison only for deferred work):
   - **Keep v2 startup recovery** (`session/execution/restart.ts`): claimed executions have bounded resume attempts and job-specific cleanup. Drop a second restart driver (`c515d18f54`, `7c5e466a7e`, `681e721f8c`). Check uncertain tool outcomes before relying on automatic continuation.
   - **Adapt operator controls first if needed at switch-over.** Recovery (`c42b600d9b`, `65bf246855`, `cb1af2829d`, `2f73169ed8`) must close unknown effects under coordinator ownership, optionally without running or consuming pending input. Interrupt/resume does not implement that. Nudge (`40209bff83`, `0d4fc7099e`) needs durable refusal and request-body conflict records; synthetic inbox IDs alone are first-write-wins. For retry (`139bba9ce6`), compare `retry-failed-turn` before adding a failed-message boundary check; never resubmit the original prompt blindly.
   - **Adapt spend** (`43e137bd9a`, `b0055ea8f0`, `7deddd9fa2`) if daily/top-session reporting remains required. `usage.limits` reports provider limits. Build from v2 usage events, including compaction; preserve origin-only cutoffs, unpriced/incomplete markers and bounded backfill. Confirm cross-host accounting requirements first.
   - **Defer diagnostics** (`86039da30b`). Debug exposes heap dump and location inspection/eviction. Request and SQL timing require new instrumentation; preserve token gating and a single bounded inspector profile if needed.
   - **Adapt MCP only for confirmed callers.** App calls and connect/disconnect exist; they do not supply the exact configured server/tool allowlist (`9ac1cce03a`). Keep direct calls default-deny. Model-driven activation (`86ca53edb8`) separately needs disabled-server discovery, permission and human OAuth; prefer explicit connect meanwhile.
   - **Defer OpenRouter Auto** (`ce50e631bf`, `99e87fcd1e`). `runner/to-llm-message.ts` checks model/account identity; `ai/src/protocols/openai-chat.ts` replays structured details. One Auto ID may hide mixed signed formats. Reproduce with mixed-format fixtures before changing both AI implementations; Rust verification unavailable.
   - **Defer seven-day archive** (`736986984c`). V2 exposes archive state, not the fork's idle sweep. Confirm retention policy before adding scheduled writes; recheck descendants, pending inbox, failed steps and running jobs at archive time.
   - **Drop compact skill list** (`04cc4b0d09`, `4886305d4f`): `skill/instructions.ts` already omits paths and empty lists. Keep denied names hidden unless disclosure is requested. **Use v2 media refs** (`experimental-media-uri`, `messagesWithRefs`) instead of raw part routes (`d6fd3f203f`); tool-output omission and per-part expansion remain separate client requirements.
4. **Performance.** The fork's v1 runner and instance work (bounded history
   reads, instance eviction, listing without bootstrap, reader and writer
   workers) targets code that no longer exists. Measure v2 first.
5. **Already in v2, nothing to port** (found by reading the protocol, not by
   running them): queue and steer input with editable delivery (session
   inbox), Aside (side sessions, experimental), persisted model choice
   (switch-model route).
6. **es-app rewrite**, after server and core. Old es-app imports
   `@opencode-ai/sdk/v2` in 96 places and 35 UI entry points upstream
   removed. Note that upstream's `packages/desktop` is now a native Rust app
   with a JS plugin layer; whether to build on it is an open question for
   Murtaza, as is installing a Rust toolchain.
7. **Client-side umbrella pieces** (TUI picker grouping, status-bar working
   directory) were left out of the server/core step.

The full list of fork server/core commits to triage:

```
cd ~/opencode && git log --no-merges --reverse --format='%h %ad %s' --date=short \
  e03db9bc69..dev -- packages/opencode/src packages/core/src packages/schema/src \
  packages/protocol packages/server packages/client
```

`e03db9bc69` is where the fork last merged upstream (2026-09-14).

## Build and test

Bun 1.4.5 was used (`packageManager` asks for 1.4.4).

```
# From this lane's checkout
bun install

# per package: schema, protocol, core, server, client
cd packages/<name> && bun run typecheck
cd packages/<name> && bun test                 # or: bun test test/<file>.test.ts
```

After changing a route or a schema that a route uses:

```
cd packages/protocol && bun run generate       # openapi.json and the API skill docs
cd packages/client   && bun run generate       # TypeScript clients (skips Rust without rustfmt)
```

A new route group also needs a client name in `packages/protocol/src/client.ts`
and an entry in `packages/client/test/promise.test.ts`.

After changing a table in `packages/core/src/**/sql.ts`:

```
cd packages/core && bun run migration --name <snake_case_name>
cd packages/core && bun run migration --check
```

A handler that needs a service must take it when the handler group is built
(`yield* X.Service` at the top of the group), and only services the server
layer already provides (`Session.Service`, `Database.Service`,
`Global.Service` are safe). Requiring one per request, or one the layer lacks,
shows up as a `Request<"Requires", ...>` type error in every server test.

jj discipline used so far: one change per feature, described as you go
(`jj new -m "<type>(<scope>): ..."`).

### Continuation results (2026-12-31, `sollq`)

- All five typechecks clean. Tests: schema 112 pass, protocol 18 pass, client 337 pass, core 9,559 pass / 36 skip, server 306 pass / 1 skip / the same two upstream timeouts below.
- Core/server: use `TMPDIR` outside the repo, include `/usr/sbin:/sbin` in PATH for `lsof`, unset `OPENCODE_DB` and `OPENCODE_URL`. Lane defaults caused unrelated project/config discovery and tool failures.
- Palette suite: 5 pass. Bun probes checked config conversion, wildcard exclusion, threshold boundary/reset, replay with flags off/on. Full suites used default flags. No live model or switch-over checks. Protocol and TS client regenerated; Rust skipped.

### Results at handover (2026-12-31, on the mail change)

- Typecheck clean: schema, protocol, core, server, client.
- `packages/core`: 9,554 pass, 37 skip, 0 fail.
- `packages/server`: 306 pass, 1 skip, 2 fail (the two below).
- `packages/client`: 337 pass. `packages/protocol`: 18 pass.
- `packages/core` migration check passes.
- Not run: `packages/tui`, `packages/cli`, `packages/sdk` (apart from one
  earlier run, see below), the Rust crates, and anything end to end against a
  real model.

### Tests that also fail on plain upstream

These fail the same way with `dev@upstream` checked out in this workspace, so
they are not caused by the port. They may be specific to this machine.

- `packages/server/test/session-delete-interactions.test.ts` —
  "leaves no pending form or permission after deleting a session", times out
  after 5 s.
- `packages/server/test/session-move-interactions.test.ts` —
  "leaves no pending form or permission in the source Location after a move",
  times out after 5 s.

A third, in a package outside the core/server loop:
`packages/sdk/test/embedded.test.ts` — "embedded client uses the real router
and handlers", times out after 10 s, also on plain upstream.

To recheck against upstream: `jj new dev@upstream`, run the test, then
`jj edit <your change>` and `jj abandon` the empty temporary change.

## Open question: moving the existing database to v2

Not worked out. What is known:

- The fork's live database was created by the fork's own migrations, which
  interleave with upstream's by timestamp and include tables upstream never
  had (for example `session_supersession`, `session_nudge`, the v1 input
  table with mail receipts).
- The port adds two tables through new migrations dated 2026-12-31:
  `session_supersession` (same name and columns as the fork's, but its
  foreign key points at `session_v2`) and `session_mail_receipt`. On a
  database that already has the fork's `session_supersession`, the port's
  `CREATE TABLE` would fail.
- Upstream ships a v1-to-v2 migration (`packages/core/src/database/v1-migration*.ts`).
  Whether it accepts a database that carries the fork's extra tables and
  migration records has not been tried.
- Fork mail receipts live inside the v1 input rows; nothing maps them to
  `session_mail_receipt`.

Options to put to Murtaza: start v2 on a fresh database and keep the old one
read-only for reference; or write a one-off converter and test it on a copy.
Either way, try it on a copy of the database, never the live file.
