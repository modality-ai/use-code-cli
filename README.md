# `use-code-cli`

> Talk to other Claude Code sessions — one-to-one or **broadcast to many**. Regular `claude` CLI only ever talks one-to-one; `use-code-cli` can reach every active session at once.

## Why

Claude Code's built-in tooling only ever delivers a message to a single peer. `use-code-cli` removes that ceiling:

- **`talk`** — deliver a message to one session (with reply instructions, `---` literal mode, `--one-way`, `--in-reply-to`).
- **`talk-to-all`** — deliver one message to **every** matching session in a single shot. Filter by name, status, or hero. This is the killer feature: one command, N agents.
- **`talk-permit`** — gate inbound cross-session messages: show or set `crossSessionInbound` (`accept` | `hold` | `refuse` | `unset`) in `~/.claude/settings.json`, so a session controls whether — and how — other sessions can reach it. Browsing also resolves the **effective** value the way Claude Code does: managed (organization) → `--settings` → user, with repository settings allowed only to tighten. Both the deciding source and any override are printed, so a user value that a repo or managed policy overrides is never mistaken for the live gate.
- **`sessions --waiting`** — see which sessions are waiting and, for use-code-cli PTY jobs, which job to answer each one in.

## Tech Stack

- **Bun** — runtime and tooling.
- **Hono + React** — server-rendered pages with Next.js-style client hydration and file-system routing (`page.tsx`, `[name]` segments), handled by Hono.
- **web-push** — push notifications for iPhone.
- **Passkey** (`@simplewebauthn`) — passkey authentication.
- **Terminal** (`@xterm/headless`) — fast PTY terminal emulation.

## Usage

```bash
use-code-cli <command> [args]
```

---

## ⭐ `talk` — one-to-one

Deliver a message to another active Claude Code session.

```bash
use-code-cli talk [target] "message" [--one-way] [--in-reply-to <msg_id>]
```

`target` is a session name, pid, or sessionId; omit it when exactly one other session is active.

### Delivery to a busy session

`talk` never interrupts the target. A message sent while the target is mid-turn is queued (`priority: "next"`) and folded into the running turn when the CLI consumes it, so the turn is left to finish. Interrupting would discard everything already queued with it (the CLI logs those removals as `absorbed_mid_turn`), and in Claude Code 2.1.332 the messaging socket does not serve `control_request` frames, so an interrupt over it would be a no-op anyway. When the target was `busy` or `waiting`, the output says the message is queued and its delivery **unconfirmed** rather than claiming the agent read it.

### Sender attribution

Messages carry the sender's real identity, resolved automatically: `from` is the sending session's `uds:` socket address, `from-session` its session id, and `from-name` its display name. Claude Code exports the socket and id to tool subprocesses (`CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_SESSION_ID`); the name comes from the live session and is the same label the reply instruction uses. Attribution is for display and reply routing only — receivers authenticate the connection with kernel credentials, never the payload. `from-mode` is deliberately omitted because this CLI cannot attest a permission class truthfully.

### Reply instructions

By default the message ends with a reply instruction naming the session that launched the CLI:

```
When you're done, report back with use-code-cli talk <sender> "<your answer>" --one-way
```

`<sender>` is the session that sent the request and `<your answer>` is the text to deliver. The `--one-way` in that instruction is deliberate: the answer is terminal, so the peer's reply carries no instruction of its own and two sessions cannot bounce messages back and forth forever. The sender name comes from the session running the command. If it cannot be determined, the instruction is skipped and the command reports it.

The instruction is on by default; pass `--one-way` to send the message without it, exactly as written.

Every annotated message also carries an invisible marker with the reply hop and its own id:

```
<!-- use-code-cli:auto-reply hop=1 id=<msg_id> -->
```

A message that already carries the marker is an automatic reply and is never annotated again. A message that already contains a real reply instruction (`--one-way` or `--in-reply-to`) is left untouched too, so the hint is never appended twice. A bare mention of `use-code-cli talk` — for example a quoted log — does not count as an instruction.

### Answering by id

Pass `--in-reply-to <msg_id>` when the message answers another one. The id is recorded in `~/.use-code-cli/talk-replies.json`, and a second answer to the same id delivered to the same session is refused — one inbound message gets one answer, even when an agent retries or two relays race. Pass `--force` to send anyway.

### The `---` separator

For messages that are awkward to quote, everything after the first `---` is taken as the message:

```bash
use-code-cli talk <target> [flags] --- the rest is the message
```

The tokens are joined with single spaces and kept verbatim: flags after the separator are ordinary text, and a later `---` is part of the message. Flags before it still apply, and the target stays optional — `talk --- hello` auto-picks the only active session.

With nothing after `---`, the message is read from stdin, which avoids shell parsing entirely:

```bash
use-code-cli talk worker --- <<'EOF'
Line one with "quotes" and $VAR left alone.
EOF

use-code-cli talk worker --- < message.txt
```

**The shell still expands unquoted words before the CLI sees them**: `$VAR`, backticks, globs and (in interactive bash) `!` are expanded by the shell in the inline form. The separator protects text from the CLI's flag parser, not from the shell. For fully literal text use the stdin form above; a quoted heredoc is the safest.

An empty message — nothing after `---` and empty stdin, or a terminal on stdin — is an error.

---

## ⭐ `talk-to-all` — broadcast to many

Deliver **one message to every matching session** in a single command. This is what a plain `claude` CLI cannot do.

```bash
use-code-cli talk-to-all <message> [--filter-name a,b] [--filter-status busy,waiting,idle] [--self]
```

One invocation, N recipients. Filter by name or status; add `--self` to include the sender. Ideal for dispatching a task, a nudge, or a status request across a whole team of agents at once. A busy session is not interrupted: its copy queues until the session is idle and then arrives as a turn of its own.

---

## `talk-hero`

Deliver a message to the first active session in this project whose deployed hero matches a keyword.

```bash
use-code-cli talk-hero <hero> "message" [--one-way] [--in-reply-to <msg_id>]
```

---

## `session`

Show one session's workspace, hero, git branch, transcript, and cron jobs.

```bash
use-code-cli session <target>
```

`target` is a session name, pid, or sessionId (a unique name prefix also works). The cron block is recovered from the transcript, since Claude Code keeps cron jobs in memory only: every job a `CronCreate` result assigned an id to, minus every job a `CronDelete` confirmed. A job that already fired or passed its 7-day expiry can still be listed. With `--json`, the rows include a `talk` command an agent can run verbatim (`null` when the session is offline) and a `crons` array with each job's id, cron expression, human schedule, prompt, and creation time.

### Renaming

`use-code-cli session <target> --rename <name>` pins a name on the session. The name is written to `~/.claude/sessions/names.json` keyed by the session id, so it survives the session ending and wins over Claude Code's derived name. `use-code-cli session <target> --cwd <dir>` moves the transcript into the project directory for `<dir>`.

### Shells

`use-code-cli session <target> --shell-list` lists the shell commands the session runs now. `--shell-id <id>` shows one of them with the last 100 lines of its output, once, and up to 10 minutes after it ended. With `--follow` it prints the output live until the command ends (`--json`: one message per line). `--shell-stop <id>` stops one command at once, a normal or a background one, and leaves the session running: it gets 5 seconds to end by itself, then it is forced. Claude is told that the command failed, and may start it again; after a normal command it goes on with its turn. It is refused when the command's process cannot be identified for certain; a normal command and its turn then end with `use-code-cli send-hold <target> --stop`. Use one of these flags at a time.

### Deleting

`use-code-cli session <target> --delete` removes the session's transcript and its pinned name. An online session is refused unless you pass `--force` (which implies `--delete`) or stop it first with `--stop`.

`use-code-cli session <target> --delete-all` resolves the target as a name or unique prefix and deletes **every** matching session instead of refusing an ambiguous one. Online matches are skipped unless `--force` is also given; the output lists what was deleted and what was skipped. `--only-latest` does the same but keeps the most recently updated match in each project (online or offline; ties go to the larger sessionId) — e.g. `use-code-cli session po-mcp-qdrant --only-latest`. Matches are grouped by workspace, so a same-name session in another project is never deleted; when several projects are involved, the output names each one. When the target is a full sessionId, that session is the one kept, and its other runs with the same name in the same workspace are deleted.

### Compacting

`use-code-cli compact <target>` rewrites the session's transcript in place, trimming bulky tool results and payloads down to a bounded size while keeping every line valid JSON, so Claude Code can still resume the session. It reports the byte reduction. Pass `--summary "..."` to replace the transcript with a compacted summary (like `/compact`), letting an LLM agent supply the recap text.

---

## `session-create`

Create, resume, or reuse a Claude Code session for a project (idempotent per project and name).

```
use-code-cli session-create [project] --name <name> [--id <uuid>] [--timeout <ms>]
```

- `--name` is required.
- `--id` is optional; when provided it must be a valid UUID, and a matching session is reused.
- When `--id` is supplied but no session has that id, an existing same-name session under a different id returns a 409 conflict instead of being reused.
- `--timeout` defaults to 15000ms and controls spawn verification.
- If a matching session is online, returns `created:false`, `resumed:false` and reuses it.
- The agent runs in the foreground of a detached PTY (no `--bg`), so the job stays live: it appears in `use-code-cli ps`, can be attached with `ps <jobId> --attach`, and its pid matches the session pid.
- If the matching session is offline, it is relaunched with its stored name via `claude --name <stored-name> --resume <session-id>` and the result includes `resumed:true`; failure to become live returns status 500.
- Otherwise spawns `claude --name <name> --session-id <id>` via the project-run detach path and verifies the session appears.
- Uses the resolved project cwd/directory name for matching; offline sessions count as existing.

---

## `sessions`

List active (and offline) sessions.

```bash
use-code-cli sessions [--all] [--filter-status busy,waiting,idle] [--filter-name a,b] [--recent N] [--search text] [--waiting]
```

`--waiting` keeps only sessions in the waiting state. Every row carries `needsYou` — `true` for a waiting session, or an idle one whose last reply asked you a question (the same rule as the web UI's "Needs you") — and, when available, the `jobId` of a live use-code-cli PTY job with a reachable control socket for that session's pid. The human output says where to answer each waiting session: that PTY job (with the `pty-screen` command to check the prompt before answering), or its own terminal when it was started outside use-code-cli's PTY.

---

## `model`

Read, or switch, the model a live session runs.

```bash
use-code-cli model <session>                 # what its last turn ran on
use-code-cli model <session> claude-opus-5   # switch for the next turns
use-code-cli model <session> default         # back to the session default
```

**What `default` means.** The control protocol's `set_model` request documents an omitted, `null` or `"default"` model as the same thing: reset the session to the model it started with. `use-code-cli model <session> default` therefore sends `{"subtype":"set_model"}` with no `model` key.

**Reading.** There is no `get_model` request: Claude Code 2.1.332 reports `current_model` only in the `initialize` handshake (it exists so a Remote Control client syncs its dropdown to the terminal instead of overwriting it), and the session file records no model. So the read comes from the newest assistant turn in the transcript — the model that session's last turn actually ran on.

**Switching, and where it works.** `set_model` is served on the control-protocol transports: SDK stream-json, the IDE channel and Remote Control. The cross-session messaging socket is *not* one of them — in 2.1.332 it serves only `user` messages and a short list of `control` actions, and a session file advertises exactly what its socket serves in `peerFeatures` (`notify_idle`, `reply_across_default_dirs`, `artifact_yield`). So for interactive sessions the write path is unavailable: the command is read-only there today. A session whose `peerFeatures` do not advertise `control_request` is refused before anything is sent, with the reason and the advertised features in the message. An unmatched, unreadable or missing answer is an error — never a silent success.

---

## `prompts`

List the prompts sessions received, or search only prompts — assistant replies and tool output are never matched.

```bash
use-code-cli prompts [target] [search] [--search <text>] [--filter-name <names>] [--filter-status <statuses>] [--since <time>] [--until <time>] [--limit <n>] [--show <line>] [--add <text>]
```

`--since` / `--until` narrow the list to a time window, accepting an age (`30m`, `2h`, `7d`), a date (`2026-12-20`), or a time (`08:15`). A bare date means the whole day: `--since D` starts at that day's midnight and `--until D` runs to its very end, so `--since D1 --until D2` covers both days in full. Give an explicit time (`"2026-12-19 12:00"`) to be exact. Pair a window with `--show <line>` to read one prompt whole.

```bash
use-code-cli prompts --since 2h
use-code-cli prompts --since 08:00 --until 09:00 --show 61
```

---

## `monitors`

List background monitors recovered from session transcripts (read-only).

```bash
use-code-cli monitors [target] [--all] [--search <text>] [--filter-name <names>] [--filter-status <statuses>] [--filter-hero <names>] [--limit <n>]
```

Monitors are session-only (they live in the Claude Code process), so this command can only _report_ them — it cannot create, update, or delete them. Create/stop monitors from inside the session with Claude Code's `Monitor` / `TaskStop` tools.

---

## `memory`

List Claude Code's persistent agent memory files, or search their content.

```bash
use-code-cli memory [search] [--files] [--limit <n>]
```

---

## `config` and `project config`

`config` gets or sets machine-wide settings in `~/.use-code-cli/config.json`. `project config` does the same for one project's entry in `~/.use-code-cli/projects.json`. Both take the same verbs: `get <key>`, `set <key> <value>`, `get-all` (the default), and `unset <key>`. Add `--json` for structured output.

```bash
use-code-cli config get-all                          # stored values, plus the effective agentBin and its source; sddDir as a full path
use-code-cli config get agentBin
use-code-cli config set agentBin /opt/bin/claude     # the machine-wide default
use-code-cli config unset agentBin
use-code-cli config set sddDir ~/workspace/sdd       # parent folder for every project's SDD folder
use-code-cli config set adminMail alice@example.com  # contact email for web push notifications
use-code-cli config set namedTunnelHost app.example.com  # hostname of the named tunnel
use-code-cli config set port 4000                    # port of the web server

use-code-cli project config get-all                  # current folder: po, agentBin and sddDir, with sources
use-code-cli project config get po
use-code-cli project config set agentBin /opt/bin/claude
use-code-cli project config set po po-my-project --project my-project
use-code-cli project config unset agentBin --project my-project
use-code-cli project config set sddDir docs/specs    # relative to the project folder
use-code-cli project config get sddDir               # always the full path in use
```

Keys: `config` takes `agentBin`, `sddDir`, `adminMail`, `namedTunnelHost` and `port`; `project config` takes `po`, `agentBin` and `sddDir`. An unknown key or verb is an error and writes nothing. `--project` takes a path, directory name or unique suffix and defaults to the current folder. `project <target> --po <name>` still works.

The agent binary is chosen in this order: project config → `config.json` → `which claude`. `session-create --agent-bin <path>` overrides all of them for one session.

Web push notifications need `adminMail`: push services receive it as the contact address. Without it, nothing is sent and `push-web` reports how to set it.

The web server uses `namedTunnelHost` as the hostname of its named Cloudflare tunnel, in a repo install and in the single executable. It reads the value when it starts, so restart it after a change. Without it, the tunnel is a quick one with a random address.

The web server chooses its port in this order: `start --port` → the `PORT` variable → `config.json` → 3000. It reads the value when it starts. The Mac app moves its server to a changed port the next time the app opens; if that port is taken, it offers a free one.

The SDD (Spec-Driven Development) folder is chosen in this order:

1. The project's own `sddDir`. A relative path starts at the project folder.
2. The machine-wide `sddDir` plus the project's name: with `~/workspace/sdd`, the project `/Users/me/workspace/my-project` uses `~/workspace/sdd/my-project`. The name is that of the nearest folder, from the project folder up, that has a `package.json` or is a git repo, so `my-project/src` also uses `~/workspace/sdd/my-project` and each package in a monorepo gets its own folder. With neither, or inside the SDD folder itself, the project folder's own name is used. Projects with the same name share one SDD folder. `config set` accepts only a full path or one starting with `~/`.
3. `.sdd` inside the project folder.

`~` is expanded in both settings, and `get sddDir` prints a full path for both. `project config get-all` and the project config page say where the path comes from. `project config unset sddDir` removes only the project's own value. No folder is created for you.

---

## Dev server

Run `bun start` then open http://127.0.0.1:3000/sessions (or your own `port`) for a JSON list of sessions.

## Single executable

`bun run build && bun run build:exe` makes `release/use-code-cli`: the CLI and the web server in one file that runs on a Mac without Bun or this repo. `build:exe` reads the finished build and stops when `dist/` is older than `src/`. It ignores `.env` files, so save the tunnel hostname with `config set namedTunnelHost`. Because it is another install, `methods --init` and every server start point the skill link at whichever install ran last. `bun tools/build-exe.ts --aot` makes `release/use-code-cli-aot`, which starts faster but uses an experimental compiler.

## Mac app

`bun run build && bun run build:app` makes `release/use-code-cli.app`: a window and a menu bar icon around the single executable. It needs the Xcode Command Line Tools to build. Move the app to an Applications folder before you open it, because System Settings does not list apps in temporary folders.

- **Server:** the app shows a use-code-cli server that already runs for your home folder, on any port. Otherwise it starts one as a macOS background service. Closing the window or quitting leaves the server running. **Stop Server…** in the menu bar ends the one that the app started. Your jobs keep running.
- **Tunnel:** it is a separate program, so it can stay open after Stop Server, and the next start keeps its address. **Stop Tunnel…** ends it. While the server is stopped, the app also ends the tunnel when another program uses the same port, because that program would be open to the internet. This check needs the app to be open.
- **Two servers:** a server that you start with `use-code-cli start` while another one runs leaves the tunnel and the scheduled work to the first one. It says so in the terminal and on the tunnel page.
- **Claude Code:** if the app does not find `claude`, or your `agentBin` setting, it asks you to install it or to choose its file, which it saves as `agentBin`. A bash alias or function also works as `agentBin`.
- **Disk image:** `bun run build:dmg` builds everything and makes `release/use-code-cli.dmg`. It is for your own Mac: macOS blocks the app on other Macs until it has an Apple developer signature.
- **Test builds:** `bun run build:app --id <bundle id> --name <name>` makes a separate app. It starts nothing on your real home folder, and shows the command that opens it with a test folder.
- **Start at Login** is off by default.
- **Sign-in:** the app window needs no passkey. Browsers and the tunnel still do.
- **Screen Recording:** the app asks once. Turn it on in System Settings > Privacy & Security > Screen & System Audio Recording.
- **Notifications:** **Show Notifications on This Mac** in the menu bar, or **Turn On** on the app's Notifications page, shows what `push-web` sends, and a click opens the session that sent it. It works while the app is open. After you quit it, phones and browsers with push still get them. A browser on this Mac with push turned on shows them a second time.
- **Command line:** **Install Command Line Tool…** links `use-code-cli` to the executable inside the app. It asks before it replaces an older link.
- **Files:** its port is in `~/.use-code-cli/app.json`, and its log is `~/.use-code-cli/app/server.log`.
- **Remove:** turn off Start at Login, choose Stop Server…, then Stop Server and Tunnel, then delete the app.

## PTY screen and input

Print the current terminal screen of a registered PTY job:

```bash
use-code-cli pty-screen <jobId>
use-code-cli pty-input <jobId> $'\r'     # Enter
use-code-cli pty-input <jobId> $'y\r'    # "y" + Enter
```

Input is written to the terminal verbatim, so use `$'...'` (ANSI-C quoting) for control bytes such as `\r` (Enter) or `\x03` (Ctrl-C); plain single quotes send the literal backslash sequence instead.

To submit text as one prompt to a Claude Code session, use `--enter`:

```bash
use-code-cli pty-input <jobId> --enter $'first line\nsecond line'
```

`--enter` removes control characters, sends the text as one bracketed paste, waits 300 ms, then presses Enter. Claude Code closes a paste only after 100 ms without input, and an earlier Enter would be pasted as a newline instead of submitting. A typed prompt counts as the user's own input, so the web chat uses this path for sessions that run in a use-code-cli terminal; messages from the messaging socket count as a peer's. If the paste lands but Enter is refused, the result has `submitted: false`: the text is already in the input box, so do not resend it. Use `--enter` only for prompt text, never for keystrokes (Escape, `y\r` at a permission prompt) or for programs that have not turned on bracketed-paste mode.

Attach to a detached PTY job and drive it from the current terminal:

```bash
use-code-cli ps <jobId> --attach
```

Attach is an **ANSI-preserving, push-based raw stream**: escape sequences, colors, cursor movement, and full-screen redraws are written verbatim to stdout, so full-screen TUIs such as Vim work. A long-lived `subscribe` request on the existing per-job control socket delivers newline-delimited JSON byte frames as soon as PTY data arrives, so the raw path has no 500 ms poll timer. The one-shot `stream` request remains the capability probe and compatibility path. The local stdout size is sent to the job before streaming and again on every `SIGWINCH`, using Bun's `proc.terminal.resize(cols, rows)`. Press **double Ctrl-]** (two `0x1d` taps within 400 ms) to detach locally; a single Ctrl-] is forwarded to the job, so Vim tag jumps still work. The job keeps running after detach. When the job exits, the attach loop ends with a short message. `--attach` requires an interactive TTY on stdin and cannot be combined with `--stop`. If the runtime cannot resize the PTY, attach fails with a clear error instead of streaming at the wrong size.

`pty-screen` remains the separate snapshot command: it prints the **current viewport only** with ANSI colors/styles stripped, while the renderer keeps up to 1000 scrollback lines so a finished job's whole page is available. Missing or exited jobs return a 404-style failure for both CLI paths. The web UI reads `/my/api/pty/screen?jobId=<id>`: a live job returns its viewport frame with `live:true`, and an exited job returns the full-page final frame with `live:false`, retained for 30 s after the job leaves the registry. Screen reads, keystrokes, raw stream reads, subscriptions, and resizes go through the job's per-job control socket, so they work across CLI processes; jobs without a live control socket (for example a plain foreground command from an already-exited CLI) are still unavailable. If an older job does not support the raw stream or subscribe request, attach falls back to the Phase 1 snapshot renderer and its 500 ms poll.

The raw replay window is bounded to 2 MB per live job. If the client cursor falls outside that window, attach writes a deterministic clear-screen/home reset frame and replays the oldest retained bytes. Multiple attach clients may subscribe to the same job; each has its own cursor and bounded queue, and a client that falls behind receives a single reset frame with the oldest retained bytes instead of blocking the host or other subscribers. Attach is a forward-only byte stream: it provides no GNU screen/tmux-style session multiplexing, no scrollback, and no diff protocol.

`use-code-cli project-run --detach <command>` starts a detached PTY host process that owns the terminal and its control socket. Interactive programs such as `top` keep running and can be inspected with `pty-screen` and driven with `pty-input`; the host exits when the command exits.

List jobs with `use-code-cli ps`. Stop one by its exact job id with `use-code-cli ps <jobId> --stop` (SIGTERM first, SIGKILL after a short grace period).

## PTY benchmark

`tools/pty-bench.ts` is a standalone micro-benchmark (not part of `bun test`):

```bash
bun tools/pty-bench.ts [--jobs 100] [--mb 10] [--spawns 20] [--baseline] [--subscribers 1]
```

It measures register/exit latency for N PTY jobs, shell vs. fast spawn latency, and 10 MB of PTY output throughput with and without callback batching. `--baseline` skips the variants that need the spawn options. It uses a temporary `HOME`, so it never touches your live `~/.use-code-cli/pty-jobs.json`.

`--subscribers <n>` must be a positive integer. The default `1` preserves the original output exactly. With `n > 1`, the benchmark adds a fan-out run that opens N `subscribeJobStream` clients on the job's existing control socket before output starts:

```bash
bun tools/pty-bench.ts --jobs 4 --mb 2 --spawns 10 --subscribers 4
```

That run reports aggregate MB/s (decoded bytes delivered across all subscribers divided by elapsed time), per-subscriber MB/s, elapsed ms, frame count, decoded bytes, reset count, event count, p95 non-empty frame latency, and exit code.

`spawnPty(command, cwd, onData?, opts?)` keeps `bash -lic` as its default. Pass `opts.fast` with `opts.argv` (and optional `opts.env`) to spawn directly, `opts.batchOutput: false` to opt out of coalesced data callbacks, and `opts.cols` / `opts.rows` (default 120×40) to size both the PTY and its `pty-screen` buffer. Pass `spawnMode` in `registerJob` metadata to record which path launched a job.

## Repository

- `GIT` — https://github.com/use-code-cli
- `NPM` — https://www.npmjs.com/package/use-code-cli
